//! Runs scripts the way the app does.

use std::time::{Duration, Instant};

use ave_graphics::script::{self, NAME, REFERENCE, SCRIPT, SOURCE};
use ave_graphics::{Moment, Node, Painter, Properties, graphic_of};
use serde_json::{Value, json};

const PAGE: (f32, f32) = (200.0, 100.0);

fn properties(source: &str) -> Properties {
    let mut properties = Properties::new();
    properties.insert(SOURCE.into(), source.into());
    properties
}

fn draw(source: &str, time: f64) -> Node {
    draw_with(&properties(source), time)
}

fn draw_with(properties: &Properties, time: f64) -> Node {
    let moment = Moment {
        time,
        duration: 4.0,
        width: PAGE.0,
        height: PAGE.1,
    };
    let graphic = graphic_of(SCRIPT, properties).expect("it compiles");
    graphic.draw(properties, &moment)
}

/// The pixels of what a script returns, 200 by 100.
fn pixels(body: &str) -> Vec<[u8; 4]> {
    let source = format!("fn render(ctx) {{ {body} }}");
    works(&source);
    let node = draw(&source, 1.0);
    let mut painter = Painter::new();
    let drawn = painter.paint(&node, PAGE, (200, 100), None);
    drawn.as_chunks().0.to_vec()
}

fn at(pixels: &[[u8; 4]], x: usize, y: usize) -> [u8; 4] {
    pixels[y * 200 + x]
}

fn close(got: [u8; 4], want: [u8; 4]) -> bool {
    got.iter().zip(want).all(|(a, b)| a.abs_diff(b) <= 4)
}

#[track_caller]
fn works(source: &str) {
    if let Err(problem) = script::check(source, &Properties::new(), 4.0, (1920.0, 1080.0)) {
        panic!("{problem}\n{}", &source[..source.len().min(600)]);
    }
}

#[track_caller]
fn problem(source: &str) -> script::ScriptError {
    let checked = script::check(source, &Properties::new(), 4.0, PAGE);
    checked.expect_err("it should not work")
}

/// What is wrong with a `render` that has this body on its second line.
#[track_caller]
fn wrong(body: &str) -> String {
    let problem = problem(&format!("fn render(ctx) {{\n{body}\n}}"));
    assert_eq!(problem.line, Some(2), "{problem}");
    problem.message
}

fn examples() -> Vec<&'static str> {
    let blocks = REFERENCE.split("```rhai\n").skip(1);
    blocks.map(|b| b.split("```").next().unwrap()).collect()
}

#[test]
fn the_examples_in_the_reference_work() {
    let examples = examples();
    assert_eq!(examples.len(), 3);
    for (i, source) in examples.iter().enumerate() {
        works(source);
        // In a tall video too.
        script::check(source, &Properties::new(), 2.0, (1080.0, 1920.0)).unwrap();
        // To look at them.
        if let Ok(folder) = std::env::var("AVE_SCRIPT_PICTURES") {
            for time in [0.5, 1.2, 2.5] {
                let moment = Moment {
                    time,
                    duration: 4.0,
                    width: 1920.0,
                    height: 1080.0,
                };
                let given = properties(source);
                let node = graphic_of(SCRIPT, &given).unwrap().draw(&given, &moment);
                save(&node, (1920.0, 1080.0), &format!("{folder}/{i}-{time}.png"));
            }
        }
    }
}

fn save(node: &Node, page: (f32, f32), path: &str) {
    let mut painter = Painter::new();
    let drawn = painter.paint(node, page, (960, 540), None);
    let over_gray = drawn
        .as_chunks()
        .0
        .iter()
        .flat_map(|&[r, g, b, a]: &[u8; 4]| {
            let behind = (70 * u32::from(255 - a) / 255) as u8;
            [r, g, b].map(|c| c.saturating_add(behind))
        });
    let picture = image::RgbImage::from_raw(960, 540, over_gray.collect()).unwrap();
    picture.save(path).unwrap();
}

#[test]
fn settings_come_from_the_script() {
    let source = r##"
        const SETTINGS = [
            #{ key: "title", type: "text", value: "Hello" },
            #{ key: "count", type: "number", value: 3, max: 10 },
            #{ key: "part", type: "number", value: 0.5, min: 0, max: 1 },
            #{ key: "side", type: "choice", options: ["left", "right"] },
            #{ key: "shown", type: "toggle", value: true },
            #{ key: "rows", type: "list", of: [#{ key: "name", type: "text", value: "Row" }],
               value: [#{ name: "A" }, #{}] },
        ];
        fn render(ctx) {
            let s = ctx.settings;
            let names = s.rows.map(|r| r.name);
            text(`${s.title} ${s.count} ${s.part} ${s.side} ${s.shown} ${names}`)
        }"##;
    let mut given = properties(source);
    let graphic = graphic_of(SCRIPT, &given).unwrap();
    assert_eq!(graphic.fields.len(), 6);
    assert_eq!(graphic.fields[0].label, "Title");
    let start = graphic.start();
    assert_eq!(start["rows"], json!([{ "name": "A" }, { "name": "Row" }]));
    let says = |given: &Properties, words: &str| {
        let wanted = format!("fn render(ctx) {{ text({words:?}) }}");
        assert!(draw_with(given, 1.0) == draw(&wanted, 1.0), "{words}");
    };
    says(&given, r#"Hello 3 0.5 left true ["A", "Row"]"#);
    given.insert("title".into(), "Bye".into());
    given.insert("count".into(), 99.into());
    given.insert("side".into(), "up".into());
    given.insert("rows".into(), json!([{ "name": "Z" }]));
    says(&given, r#"Bye 10 0.5 left true ["Z"]"#);
    // Scripts with the same settings do not each take memory for them.
    let mut other = given.clone();
    other.insert(SOURCE.into(), format!("{source} // changed").into());
    assert!(std::ptr::eq(graphic, graphic_of(SCRIPT, &other).unwrap()));
}

#[test]
fn says_what_is_wrong_with_settings() {
    let wrong = |settings: &str| {
        let source = format!("fn render(ctx) {{ text(\"\") }}\nconst SETTINGS = {settings};");
        let problem = problem(&source);
        assert_eq!(problem.line, Some(2));
        problem.message
    };
    assert!(wrong("#{}").contains("list of maps"));
    assert!(wrong(r#"[#{ type: "text" }]"#).contains("needs a `key`"));
    assert!(wrong(r#"[#{ key: "$script", type: "text" }]"#).contains("needs a `key`"));
    assert!(wrong(r#"[#{ key: "a", type: "texts" }]"#).contains("\"text\""));
    assert!(wrong(r#"[#{ key: "a" }]"#).contains("give it a `type`"));
    assert!(wrong(r#"[#{ key: "a", type: "choice" }]"#).contains("options"));
    assert!(wrong(r#"[#{ key: "a", type: "number", value: 5, max: 2 }]"#).contains("between"));
    assert!(wrong(r#"[#{ key: "a", type: "text", default: "" }]"#).contains("`default`"));
    let twice = r#"[#{ key: "a", type: "text" }, #{ key: "a", type: "text" }]"#;
    assert!(wrong(twice).contains("two settings"));
}

#[test]
fn mistakes_are_explained() {
    let late = "let s = ctx; let t = s.settings; text([1].map(|x| t)[0]) } fn f() { ()";
    assert!(wrong(late).contains("text() takes words"));
    for (body, expected) in [
        ("text(\"a\", #{ colr: \"red\" })", "Did you mean `color`?"),
        (
            "text(\"a\", #{ transform: \"scale(2)\" })",
            "use x, y, scale",
        ),
        (
            "row(#{ width: \"wide\" })",
            "`width`: \"wide\" is not a size",
        ),
        (
            "row(#{ background: \"reddish\" })",
            "not a color or a gradient",
        ),
        ("row(#{ width: 1.0 / 0.0 })", "endless"),
        ("row(#{ align_items: \"middle\" })", "\"center\""),
        ("row(#{}, [\"words\"])", "Put words in text()"),
        (
            "row(#{}, [circle(1, 1, 1, #{ fill: \"red\" })])",
            "not a column()",
        ),
        ("drawing(#{}, [])", "needs a `view`"),
        (
            "drawing(#{ view: [9, 9] }, [circle(1, 1, 1, #{})])",
            "cannot be seen",
        ),
        (
            "drawing(#{ view: [9, 9] }, [path(\"nope\", #{ fill: \"red\" })])",
            "not a path",
        ),
        ("txt(\"a\")", "Did you mean `text`?"),
        ("text(\"a\", 5)", "text(\"words\", #{ style })"),
        ("text(nothing)", "no variable `nothing`"),
        ("text(ctx.settings.title)", "ctx.settings"),
        ("interpolate(1, [0, 1], [5])", "same length"),
        ("interpolate(1, [0, 1], [0, 1], \"fast\")", "ease_out"),
        ("row(#{ border: \"thick\" })", "2px solid #fff"),
        ("row(#{ box_shadow: \"big\" })", "not a shadow"),
        (
            "let n = 0; [1].for_each(|x| n += x); text(n)",
            "cannot be changed",
        ),
        (
            "let a = []; [1].for_each(|x| a.push(x)); text(a[0])",
            "cannot be changed",
        ),
        (
            "let m = #{ a: 1 }; [1].for_each(|x| m.a = x); text(m.a)",
            "cannot be changed",
        ),
        (
            "helper(5) } fn helper(x) { row(#{ width: \"?\" })",
            "`width`",
        ),
    ] {
        let message = wrong(body);
        assert!(message.contains(expected), "{body}\n{message}");
    }
    assert!(
        problem("fn render(ctx) { let a = 1; }")
            .message
            .contains("returns nothing")
    );
    assert!(
        problem("fn draw(ctx) { }")
            .message
            .contains("fn render(ctx)")
    );
    assert_eq!(problem("fn render(ctx) {\n let = 5;\n}").line, Some(2));
    // Mistakes that only happen later on are found as well.
    let late = problem("fn render(ctx) { if ctx.time > 3.5 { oops() } else { text(\"a\") } }");
    assert!(late.message.contains("of 4 seconds"), "{late}");
}

#[test]
fn scripts_cannot_hold_up_the_app() {
    let start = Instant::now();
    for (body, expected) in [
        ("loop { }", "too long"),
        ("let x = 0; while true { x += 1; } x", "too long"),
        ("let s = \"aaaaaaaa\"; loop { s += s; } s", "too large"),
        ("let a = [1]; loop { a += a; } a", "too large"),
        ("let a = []; loop { a.push([1, 2, 3]); } a", "too l"),
        (
            "let a = row(#{}); loop { a = row(#{}, [a, a]); } a",
            "more than",
        ),
        (
            "let a = row(#{}); loop { a = row(#{}, [a]); } a",
            "more than",
        ),
        ("again(1) } fn again(x) { again(x + 1)", "without end"),
        ("eval(\"1\")", "eval"),
        ("import \"x\" as y; 1", "import"),
        ("timestamp()", "no function"),
    ] {
        let source = format!("fn render(ctx) {{\n{body}\n}}");
        let message = problem(&source).message;
        assert!(message.contains(expected), "{body}\n{message}");
    }
    // The same when it happens before anything is drawn.
    assert!(
        problem("loop { } fn render(ctx) { }")
            .message
            .contains("too long")
    );
    assert!(
        start.elapsed() < Duration::from_secs(60),
        "{:?}",
        start.elapsed()
    );
}

#[test]
fn deep_scripts_fit_on_the_stack_of_any_thread() {
    let deep = |levels: usize| {
        let open = "column(#{ width: \"100%\" }, [".repeat(levels);
        format!(
            "fn render(ctx) {{ {open} text(\"a\") {} }}",
            "])".repeat(levels)
        )
    };
    let run = move || {
        works(&deep(25));
        let too_deep = problem(&deep(500)).message;
        assert!(too_deep.to_lowercase().contains("complex"), "{too_deep}");
        let grown = "let a = text(\"a\"); for i in 0..55 { a = column(#{}, [a]); } a";
        works(&format!("fn render(ctx) {{ {grown} }}"));
        let sum = format!("fn render(ctx) {{ text({}1) }}", "1 + ".repeat(1000));
        problem(&sum);
    };
    std::thread::spawn(run).join().unwrap();
}

#[test]
fn whatever_goes_wrong_nothing_is_drawn() {
    let broken = draw("fn render(ctx) { oops() }", 1.0);
    assert!(broken == draw("fn render(ctx) { [] }", 1.0));
    assert!(graphic_of(SCRIPT, &properties("fn render(")).is_none());
    assert!(graphic_of(SCRIPT, &Properties::new()).is_none());
}

#[test]
fn the_name_is_what_people_see() {
    let mut given = properties("fn render(ctx) { [] }");
    given.insert(NAME.into(), Value::from("Intro"));
    let graphic = graphic_of(SCRIPT, &given).unwrap();
    assert_eq!(graphic.words(&given).as_deref(), Some("Intro"));
}

#[test]
fn values_behave_as_people_expect() {
    let equal = |expression: &str, words: &str| {
        let got = draw(&format!("fn render(ctx) {{ text({expression}) }}"), 1.0);
        let want = draw(&format!("fn render(ctx) {{ text({words:?}) }}"), 1.0);
        assert!(got == want, "{expression} is not {words}");
    };
    equal("1 / 2", "0.5");
    equal("format_number(1234567.891, 2)", "1,234,567.89");
    equal("format_number(-0.4)", "0");
    equal("format_number(999)", "999");
    equal("interpolate(0.5, [0, 1], [10, 20])", "15.0");
    equal("interpolate(9, [0, 1, 2], [10, 20, 0])", "0.0");
    equal("interpolate(1, [0, 1, 2], [10, 20, 0])", "20.0");
    equal(
        "interpolate(0.5, [0, 1], [\"#000000\", \"#ffffff\"])",
        "#808080",
    );
    equal("min(1, 2.5)", "1.0");
    equal("random(1) == random(1)", "true");
    equal("random(1) == random(2)", "false");
    equal("spring(0)", "0.0");
    equal("round(sin(PI / 2))", "1.0");
    equal(
        "[#{ a: [1], b: 2 }].map(|m| m.a.map(|x| x + m.b))[0][0]",
        "3",
    );
    equal("[1, 2].map(|x, i| x * i)[1]", "2");
    let constants = "const BIG = 5; let small = 2; fn render(ctx) { text(add()) } \
                     fn add() { [1].map(|x| x + BIG + small)[0] }";
    works(constants);
    assert!(draw(constants, 1.0) == draw("fn render(ctx) { text(\"8\") }", 1.0));
}

#[test]
fn boxes_go_where_the_styles_say() {
    let red = [255, 0, 0, 255];
    let p = pixels(r#"row(#{ left: 50, top: 20, width: 40, height: 30, background: "red" })"#);
    assert_eq!(at(&p, 51, 21), red);
    assert_eq!(at(&p, 89, 49), red);
    assert_eq!(at(&p, 48, 21)[3] + at(&p, 91, 49)[3], 0);
    // Moved by half its own size, then turned.
    let p = pixels(
        r#"row(#{ left: "50%", top: "50%", x: "-50%", y: "-50%", width: 60, height: 10,
                 rotate: 90, background: "red" })"#,
    );
    assert_eq!(at(&p, 100, 25), red);
    assert_eq!(at(&p, 80, 50)[3], 0);
    let p = pixels(
        r#"layer(#{}, [layer(#{ background: "red" }), layer(#{ background: "blue", right: "50%" })])"#,
    );
    assert_eq!((at(&p, 50, 50), at(&p, 150, 50)), ([0, 0, 255, 255], red));
}

#[test]
fn colors_run_into_each_other() {
    let full = |background: &str| pixels(&format!("layer(#{{ background: \"{background}\" }})"));
    let p = full("linear-gradient(90deg, #000, #fff)");
    assert!(
        close(at(&p, 100, 50), [128, 128, 128, 255]),
        "{:?}",
        at(&p, 100, 50)
    );
    assert!(at(&p, 2, 50)[0] < 8 && at(&p, 197, 50)[0] > 247);
    let p = full("linear-gradient(#000, #fff)");
    assert!(close(at(&p, 10, 50), [129, 129, 129, 255]));
    // Corner to corner, with the other corners halfway.
    let p = full("linear-gradient(to bottom right, #000, #fff)");
    assert!(
        close(at(&p, 199, 0), [128, 128, 128, 255]),
        "{:?}",
        at(&p, 199, 0)
    );
    let p = full("radial-gradient(circle 50px at 100px 50px, #f00, #00f)");
    assert!(
        close(at(&p, 100, 50), [252, 0, 3, 255]),
        "{:?}",
        at(&p, 100, 50)
    );
    assert!(
        close(at(&p, 125, 50), [126, 0, 129, 255]),
        "{:?}",
        at(&p, 125, 50)
    );
    assert_eq!(at(&p, 5, 5), [0, 0, 255, 255]);
    let p = full("radial-gradient(transparent 50%, #000)");
    assert_eq!(at(&p, 100, 50)[3], 0);
    let p = full("repeating-linear-gradient(90deg, #f00 0 10px, #00f 10px 20px)");
    assert_eq!(
        (at(&p, 45, 9), at(&p, 55, 9)),
        ([255, 0, 0, 255], [0, 0, 255, 255])
    );
    let p = full("conic-gradient(#f00 0deg 90deg, #00f 90deg)");
    assert_eq!(
        (at(&p, 150, 20), at(&p, 50, 20)),
        ([255, 0, 0, 255], [0, 0, 255, 255])
    );
    // Several, with the first on top.
    let p = full("linear-gradient(90deg, #f00 50%, transparent 50%), #00f");
    assert_eq!(
        (at(&p, 50, 50), at(&p, 150, 50)),
        ([255, 0, 0, 255], [0, 0, 255, 255])
    );
}

#[test]
fn effects_work() {
    let dot = "row(#{ left: 80, top: 30, width: 40, height: 40, background: \"#fff\"";
    let p = pixels(&format!("{dot}, blur: 8 }})"));
    assert!(at(&p, 100, 50)[3] > 200 && (90..170).contains(&at(&p, 80, 50)[3]));
    let p = pixels(&format!("{dot}, drop_shadow: \"50px 0 0 #f00\" }})"));
    assert_eq!(
        (at(&p, 100, 50), at(&p, 150, 50)),
        ([255; 4], [255, 0, 0, 255])
    );
    let p = pixels(
        "layer(#{ background: \"#fff\", mask: \"linear-gradient(90deg, #000 50%, transparent 50%)\" })",
    );
    assert_eq!((at(&p, 50, 50), at(&p, 150, 50)), ([255; 4], [0; 4]));
    let p = pixels(
        "[layer(#{ background: \"#808080\" }), layer(#{ background: \"#f00\", blend: \"multiply\" })]",
    );
    assert!(
        close(at(&p, 50, 50), [128, 0, 0, 255]),
        "{:?}",
        at(&p, 50, 50)
    );
    // A mask must not touch what is around it.
    let p = pixels(
        "[layer(#{ background: \"#00f\" }), row(#{ width: 50, height: 50, background: \"#f00\", mask: \"transparent\" })]",
    );
    assert_eq!(
        (at(&p, 10, 10), at(&p, 150, 50)),
        ([0, 0, 255, 255], [0, 0, 255, 255])
    );
    let p = pixels("[layer(#{ background: \"#000\" }), grain(#{ seed: 3 })]");
    let gray: Vec<u8> = p.iter().map(|p| p[0]).collect();
    assert!(gray.iter().any(|g| *g < 30) && gray.iter().any(|g| *g > 220));
}

#[test]
fn letters_take_gradients_and_outlines() {
    let style = "font_size: 90, font_weight: 900, line_height: 1";
    let p = pixels(&format!(
        "text(\"HHH\", #{{ {style}, color: \"linear-gradient(90deg, #f00, #00f)\" }})"
    ));
    let opaque: Vec<(usize, [u8; 4])> = (0..200)
        .map(|x| (x, at(&p, x, 50)))
        .filter(|(_, p)| p[3] == 255)
        .collect();
    let (first, last) = (opaque[0].1, opaque[opaque.len() - 1].1);
    assert!(first[0] > 200 && last[2] > 200, "{first:?} {last:?}");
    let p = pixels(&format!(
        "text(\"I\", #{{ {style}, color: \"#fff\", text_stroke: \"6px #f00\", left: 50 }})"
    ));
    let row: Vec<[u8; 4]> = (0..200).map(|x| at(&p, x, 50)).collect();
    assert!(row.contains(&[255; 4]) && row.contains(&[255, 0, 0, 255]));
}

#[test]
fn shapes_draw_themselves() {
    let shapes = |inside: &str| pixels(&format!("drawing(#{{ view: [200, 100] }}, [{inside}])"));
    let red = [255, 0, 0, 255];
    let half = shapes("line(0, 50, 200, 50, #{ stroke: \"#f00\", stroke_width: 10, draw: 0.5 })");
    assert_eq!((at(&half, 90, 50), at(&half, 110, 50)), (red, [0; 4]));
    let p = shapes("group(#{ x: 100 }, [rect(0, 0, 50, 50, #{ fill: \"#f00\" })])");
    assert_eq!((at(&p, 25, 25), at(&p, 125, 25)), ([0; 4], red));
    let turned = "line(50, 50, 150, 50, #{ stroke: \"#f00\", stroke_width: 6, rotate: 90 })";
    let p = shapes(turned);
    assert_eq!((at(&p, 100, 20), at(&p, 60, 50)), (red, [0; 4]));
    let p =
        shapes("rect(50, 0, 100, 100, #{ fill: \"linear-gradient(90deg, #f00 50%, #00f 50%)\" })");
    assert_eq!((at(&p, 60, 50), at(&p, 140, 50)), (red, [0, 0, 255, 255]));
}

#[test]
fn odd_numbers_never_bring_the_app_down() {
    for number in ["0", "-5", "1e-9", "99999", "1e300", "-1e300", "0.5"] {
        for name in [
            "width",
            "height",
            "padding",
            "margin",
            "border_radius",
            "blur",
            "x",
            "rotate",
            "scale",
            "skew",
            "gap",
            "left",
            "aspect_ratio",
            "opacity",
        ] {
            works(&format!(
                "fn render(ctx) {{ row(#{{ background: \"linear-gradient(#f00, #00f)\", \
                 border: \"3px solid #fff\", {name}: {number} }}, [text(\"abc\")]) }}"
            ));
        }
        for name in ["font_size", "letter_spacing", "font_weight"] {
            works(&format!(
                "fn render(ctx) {{ text(\"Some words\", #{{ {name}: {number} }}) }}"
            ));
        }
        works(&format!(
            "fn render(ctx) {{ drawing(#{{ view: [100, 100] }}, [
                circle(50, {number}, {number}, #{{ stroke: \"#fff\", stroke_width: {number}, draw: 0.5 }}),
                rect({number}, 5, {number}, 20, #{{ fill: \"#fff\", scale: {number}, border_radius: {number} }}),
            ]) }}"
        ));
    }
}

#[test]
fn a_frame_takes_little_time() {
    let source = examples()[2];
    let given = properties(source);
    let graphic = graphic_of(SCRIPT, &given).unwrap();
    let start = Instant::now();
    for i in 0..200 {
        let moment = Moment {
            time: f64::from(i) / 50.0,
            duration: 4.0,
            width: 1920.0,
            height: 1080.0,
        };
        graphic.draw(&given, &moment);
    }
    let each = start.elapsed() / 200;
    println!("{each:?} per frame");
    assert!(each < Duration::from_millis(20), "{each:?}");
}
