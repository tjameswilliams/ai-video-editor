# The language

A graphic is a script in Rhai, a small language that looks like Rust and JavaScript. It has one function, `render(ctx)`, that returns what to draw at one moment. It is called again for every frame. Everything that moves is calculated from `ctx.time`.

```rhai
const SETTINGS = [
    #{ key: "title", label: "Title", type: "text", value: "Launch day" },
    #{ key: "accent", label: "Accent color", type: "color", value: "#ff5600" },
];
const DISPLAY = "'Helvetica Neue', sans-serif";

fn render(ctx) {
    let s = ctx.settings;
    let enter = interpolate(ctx.time, [0, 0.6], [0, 1], "ease_out");
    let leave = interpolate(ctx.time, [ctx.duration - 0.4, ctx.duration], [1, 0]);
    column(#{
        width: "100%", height: "100%",
        align_items: "center", justify_content: "center",
        gap: 24, opacity: enter * leave,
    }, [
        text(s.title, #{
            font_family: DISPLAY, font_size: 120, font_weight: 800, color: "#ffffff",
            text_shadow: "0 6px 24px rgba(0,0,0,0.6)", y: 40 * (1 - enter),
        }),
        box(s.accent, 260 * enter),
    ])
}

fn box(color, width) {
    row(#{ width: width, height: 8, border_radius: 4, background: color })
}
```

- `ctx` has `time` and `duration` in seconds, `progress` (0 to 1), `width` and `height` in pixels (usually 1920 by 1080, but it has to look right in other sizes), and `settings`.
- Maps are written `#{ key: value }`, lists `[a, b]`. Variables are `let`, constants at the top are `const`. Functions are `fn name(a, b) { .. }`.
- The last expression of a function is its result. `if a { b } else { c }` is an expression too. There is no `? :`.
- Text with values in it uses backticks: `` `${amount}%` ``.
- Loops: `for i in 0..5 { .. }`. Build lists with `list.push(x)`, or `list.map(|item, i| ..)`: the second value of the function is the index.
- A `|x| ..` function can use the variables around it, but not change them. Use a `for` loop to add things up or to push to a list.
- Combine styles with `+`: `BASE + #{ color: "#fff" }`.
- `5 / 2` is 2.5. Use `.to_int()` for whole numbers and `%` for the remainder.
- Not available: classes, imports, random numbers that differ each time, the date, files and the internet.

# What to draw

- `column(#{ style }, [children])` puts its children below each other, `row(..)` next to each other. Without children it is a plain box. They work like CSS flexbox.
- `layer(#{ style }, [children])` is a column that lies over the whole of its parent and takes no room. Use it for backgrounds, vignettes and things that overlap.
- `text(words, #{ style })`. For parts that look different: `text(["Only ", span("$9", #{ color: "#22d3ee", font_weight: 800 })], #{ style })`. A span takes `color`, `font_size`, `font_weight`, `font_style` and `text_transform`.
- `image(file, #{ object_fit: "cover", .. })` shows a picture from a setting of type `picture`. Never write a file name or an address yourself.
- `drawing(#{ view: [width, height], .. }, [shapes])` draws shapes on a page of that size, which is scaled to fit its box. Add `stretch: true` to fill the box instead.
- `grain(#{ seed: (ctx.time * 12).floor(), opacity: 0.08, blend: "overlay" })` lays film grain over what is before it in the list.

Later children cover earlier ones. `()` in a list is skipped, so `if show { text(..) }` works there, and so do lists in lists.

# Styles

They are CSS properties with underscores. Sizes are numbers of pixels or text like `"50%"`. An unknown style is an error.

- Size and place: `width`, `height`, `min_width`, `max_width`, `min_height`, `max_height`, `aspect_ratio`, `padding`, `margin` (a number, `[vertical, horizontal]` or `[top, right, bottom, left]`, also `padding_left`, `margin_top` and so on), `gap`, `align_items`, `align_self`, `justify_content`, `flex_grow`, `flex_shrink`, `flex_wrap`, `flex_direction`.
- `left`, `top`, `right`, `bottom` and `inset` take a thing out of the flow and place it in its parent, like `position: absolute` in CSS.
- Moving, without affecting the rest: `x`, `y` (pixels, or `"-50%"` of its own size), `scale` (a number or `[across, down]`), `rotate` and `skew` in degrees, `transform_origin` (`"left center"`).
- Looks: `background` (a color, a gradient, or several with commas), `border` (`"2px solid #fff"`), `border_radius` (a number, four numbers in a list, or `"50%"`), `box_shadow`, `opacity`, `overflow: "hidden"`.
- Effects: `blur` (pixels), `drop_shadow` (`"0 0 12px #39ff88"`, follows the shape of text and drawings), `mask` (a gradient, shows only where it is opaque), `blend` (`"screen"`, `"multiply"`, `"overlay"`, `"soft-light"`; only with other things in this graphic, never with the video).
- Text: `color` (may be a gradient), `font_family`, `font_size`, `font_weight` (100 to 900), `font_style: "italic"`, `line_height` (a multiple, such as 1.1), `letter_spacing` (pixels or `"0.1em"`), `text_align`, `text_shadow`, `text_stroke` (`"4px #000"`, an outline around the letters), `text_transform: "uppercase"`, `white_space: "nowrap"`, `text_overflow: "ellipsis"`, `tabular_numbers: true` (for counting).
- Colors and gradients are as in CSS: `"#ff5600"`, `"rgba(0,0,0,0.5)"`, `"linear-gradient(90deg, #f00, #00f 80%)"`, `"radial-gradient(circle at 50% 40%, #fff, transparent 70%)"`, `"conic-gradient(..)"`, `"repeating-linear-gradient(..)"`.
- There is no `transform`, `filter`, `backdrop_filter`, `z_index` or `display`.

# Shapes in a drawing

`path("M0 0 L10 10 Z", #{..})` as in SVG, `circle(x, y, radius, #{..})`, `ellipse(x, y, radius_x, radius_y, #{..})`, `rect(x, y, width, height, #{..})`, `line(x1, y1, x2, y2, #{..})`, `polyline([[x, y], ..], #{..})`, `polygon([[x, y], ..], #{..})`, `group(#{..}, [shapes])`.

Their styles: `fill`, `stroke` (colors or gradients), `stroke_width`, `stroke_linecap`, `stroke_linejoin`, `stroke_dasharray: [4, 8]`, `stroke_dashoffset`, `opacity`, `x`, `y`, `scale`, `rotate`, `transform_origin: [50, 50]` (a point in the drawing; normally the middle of the shape), and `draw`: how much of the line is drawn, from 0 to 1. Animate `draw` to have a line draw itself.

# Movement

- `interpolate(value, [0, 1, 2], [0, 100, 50])` goes from number to number, or from color to color. It stops at both ends. A fourth value sets the easing: `"linear"`, `"ease_in"`, `"ease_out"`, `"ease_in_out"`, `"expo_out"`, `"back_out"`, `"elastic_out"`, `"bounce_out"`, or a curve like `[0.16, 1, 0.3, 1]`.
- `spring(seconds)` goes from 0 to 1 with a small bounce. `spring(ctx.time - 0.3, #{ damping: 14, stiffness: 120 })` starts after 0.3 seconds and bounces less.
- `ease("ease_out", part)`, `lerp(from, to, part)`, `clamp(value, least, most)`.
- `random(seed)` is from 0 to 1 and always the same for the same seed, such as `` random(`x${i}`) ``. `wiggle(seed, ctx.time)` wanders smoothly between -1 and 1.
- `sin`, `cos` (in radians), `PI`, `TAU`, `abs`, `min`, `max`, `sqrt`, `floor`, `ceil`, `round`.
- `mix(color, color, part)`, `alpha(color, opacity)`.
- `format_number(1234.5, 0)` gives `1,235`. Always use it to show numbers that change, as `${1.0}` gives `1.0`.

# Settings

`SETTINGS` lists what people can change without you. Make every text a setting, and the main colors, numbers and pictures. Each has a `key`, a `label`, a `type` and a `value` to start with:

- `text`, `long_text`, `color`, `font`, `picture`
- `number`, with `min`, `max` and perhaps `step`
- `toggle`: `true` or `false`
- `choice`, with `options: ["left", "right"]`
- `list`, with the settings of its items: `#{ key: "steps", label: "Steps", type: "list", of: [#{ key: "name", label: "Name", type: "text" }], value: [#{ name: "Plan" }, #{ name: "Build" }] }`. Use it for anything there can be more or fewer of, and make the layout work for any number.

# Example: a chart that counts

```rhai
const SETTINGS = [
    #{ key: "title", label: "Title", type: "text", value: "Monthly users" },
    #{ key: "total", label: "Total", type: "number", value: 12480, min: 0, max: 1000000 },
    #{ key: "accent", label: "Accent color", type: "color", value: "#22d3ee" },
    #{ key: "months", label: "Months", type: "list",
        of: [
            #{ key: "name", label: "Name", type: "text", value: "Month" },
            #{ key: "value", label: "Value", type: "number", value: 50, min: 0, max: 100 },
        ],
        value: [
            #{ name: "Jan", value: 32 }, #{ name: "Feb", value: 48 },
            #{ name: "Mar", value: 61 }, #{ name: "Apr", value: 94 },
        ] },
];
const FONT = "Inter, 'Helvetica Neue', sans-serif";

fn render(ctx) {
    let s = ctx.settings;
    let enter = spring(ctx.time, #{ damping: 18, stiffness: 120 });
    let leave = interpolate(ctx.time, [ctx.duration - 0.4, ctx.duration], [1, 0], "ease_in");
    let count = s.total * interpolate(ctx.time, [0.3, 1.8], [0, 1], "ease_out");
    let bars = s.months.map(|month, i| bar(month, s.accent, spring(ctx.time - 0.4 - i * 0.12)));
    column(#{ width: "100%", height: "100%", align_items: "center", justify_content: "center" }, [
        column(#{
            width: ctx.width * 0.46, padding: [44, 52], gap: 30, border_radius: 32,
            background: "linear-gradient(160deg, rgba(15,23,42,0.94), rgba(30,41,59,0.9))",
            border: "1px solid rgba(255,255,255,0.12)",
            box_shadow: "0 30px 80px rgba(0,0,0,0.45)",
            opacity: clamp(enter, 0, 1) * leave, y: 60 * (1 - enter),
        }, [
            text(s.title, #{ font_family: FONT, font_size: 34, color: "#94a3b8" }),
            text(format_number(count, 0), #{
                font_family: FONT, font_size: 110, font_weight: 800, line_height: 1,
                color: `linear-gradient(90deg, #ffffff, ${s.accent})`, tabular_numbers: true,
            }),
            row(#{ height: 240, gap: 22, align_items: "flex-end" }, bars),
        ]),
    ])
}

fn bar(month, accent, grown) {
    column(#{ flex_grow: 1, height: "100%", justify_content: "flex-end", gap: 12 }, [
        column(#{
            height: `${month.value * 0.8}%`, border_radius: [12, 12, 4, 4],
            background: `linear-gradient(0deg, ${alpha(accent, 0.25)}, ${accent})`,
            scale: [1, grown], transform_origin: "center bottom",
        }),
        text(month.name, #{ font_family: FONT, font_size: 24, color: "#cbd5e1", text_align: "center" }),
    ])
}
```

# Example: a line drawing with particles

```rhai
const SETTINGS = [
    #{ key: "label", label: "Label", type: "text", value: "All systems go" },
    #{ key: "color", label: "Color", type: "color", value: "#34d399" },
];

fn render(ctx) {
    let s = ctx.settings;
    let around = interpolate(ctx.time, [0.1, 0.9], [0, 1], "ease_in_out");
    let check = interpolate(ctx.time, [0.8, 1.2], [0, 1], "ease_out");
    let words = interpolate(ctx.time, [1.1, 1.6], [0, 1], "ease_out");
    let sparks = [];
    for i in 0..24 {
        let angle = i / 24 * TAU;
        let far = interpolate(ctx.time - 1.0, [0, 0.8], [60, 92 + random(i) * 20], "expo_out");
        sparks.push(circle(100 + cos(angle) * far, 100 + sin(angle) * far, 1.6, #{
            fill: s.color, opacity: interpolate(ctx.time - 1.0, [0, 0.1, 0.9], [0, 1, 0]),
        }));
    }
    column(#{ width: "100%", height: "100%", align_items: "center", justify_content: "center", gap: 30 }, [
        drawing(#{ view: [200, 200], width: 380, height: 380, drop_shadow: `0 0 14px ${alpha(s.color, 0.6)}` }, [
            circle(100, 100, 56, #{ fill: "rgba(0,0,0,0.45)", stroke: s.color, stroke_width: 7, stroke_linecap: "round", draw: around, rotate: -90 }),
            path("M74 102 L93 121 L128 82", #{ stroke: "#ffffff", stroke_width: 9, stroke_linecap: "round", stroke_linejoin: "round", draw: check }),
            sparks,
        ]),
        text(s.label, #{
            font_size: 64, font_weight: 700, opacity: words, y: 24 * (1 - words),
            text_shadow: "0 4px 18px rgba(0,0,0,0.8)",
        }),
    ])
}
```
