// The original app's effects. Each reads the whole picture as the one before
// left it and draws it again, at the size of the source and before the picture
// is flipped, turned, zoomed and placed. Positions run from 0 to 1 with y up,
// as in the original, so that the noise is the same too.

struct Effect {
    // Of the picture, in pixels.
    size: vec2f,
    // Seconds.
    time: f32,
    // Changes 30 times a second.
    seed: f32,
    // How much of the effect is blended in.
    blend: f32,
    // Counts the passes of effects that need more than one.
    pass_number: f32,
    // In the order of `settings` in effects.rs.
    a: vec4f,
    b: vec4f,
}

@group(0) @binding(0) var<uniform> fx: Effect;
@group(1) @binding(0) var source: texture_2d<f32>;
@group(1) @binding(1) var smooth_sampler: sampler;

// The color at a position, not multiplied by its transparency.
fn tex(uv: vec2f) -> vec4f {
    let c = textureSampleLevel(source, smooth_sampler, vec2f(uv.x, 1.0 - uv.y), 0.0);
    let color = select(c.rgb / c.a, vec3f(0.0), c.a <= 0.0);
    return clamp(vec4f(color, c.a), vec4f(0.0), vec4f(1.0));
}

fn uv_at(at: vec4f) -> vec2f {
    return vec2f(at.x / fx.size.x, 1.0 - at.y / fx.size.y);
}

// The pixel, counted from the bottom.
fn pixel_at(at: vec4f) -> vec2f {
    return vec2f(at.x, fx.size.y - at.y);
}

fn finish(at: vec4f, color: vec3f, alpha: f32) -> vec4f {
    let drawn = vec4f(clamp(color, vec3f(0.0), vec3f(1.0)) * alpha, alpha);
    if fx.blend >= 1.0 {
        return drawn;
    }
    return mix(textureLoad(source, vec2i(at.xy), 0), drawn, fx.blend);
}

// Noise between 0 and 1.
fn hash(at: vec2f) -> f32 {
    var p = fract(at * vec2f(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}

fn luma(c: vec3f) -> f32 {
    return dot(c, vec3f(0.299, 0.587, 0.114));
}

fn darker_corners(uv: vec2f, amount: f32) -> f32 {
    let d = uv - 0.5;
    return 1.0 - amount * dot(d, d);
}

@fragment
fn color_correction(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let exposure = fx.a.x;
    let contrast = fx.a.y;
    let saturation = fx.a.z;
    let temperature = fx.a.w;
    let tint = fx.b.x;
    let vignette = fx.b.y;
    let uv = uv_at(at);
    let c = tex(uv);
    var col = c.rgb * exp2(exposure * 2.0);
    col = (col - 0.5) * (1.0 + contrast) + 0.5;
    col = mix(vec3f(luma(col)), col, 1.0 + saturation);
    col += vec3f(temperature * 0.10, 0.0, -temperature * 0.10);
    col += vec3f(tint * 0.05, -tint * 0.05, tint * 0.05);
    return finish(at, col * darker_corners(uv, vignette * 1.4), c.a);
}

fn grade(preset: u32, c: vec3f) -> vec3f {
    let l = luma(c);
    switch preset {
        // Teal and orange
        case 0u: {
            let cool = c * vec3f(0.85, 1.0, 1.15);
            let warm = c * vec3f(1.15, 1.0, 0.8);
            return (mix(cool, warm, smoothstep(0.25, 0.75, l)) - 0.5) * 1.1 + 0.5;
        }
        // Vintage: warm, lifted, less saturated
        case 1u: {
            return mix(vec3f(l), c, 0.75) * vec3f(1.1, 1.0, 0.85) * 0.9 + 0.06;
        }
        // Faded film: lifted blacks
        case 2u: { return mix(vec3f(l), c, 0.85) * 0.85 + 0.10; }
        // Black and white with contrast
        case 3u: { return vec3f((l - 0.5) * 1.4 + 0.5); }
        // Cinematic: more contrast, cool shadows
        default: {
            return (c - 0.5) * 1.2 + 0.5 + vec3f(-0.03, 0.0, 0.06) * (1.0 - l);
        }
    }
}

@fragment
fn look(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let preset = u32(fx.a.x);
    let strength = fx.a.y;
    let c = tex(uv_at(at));
    let graded = clamp(grade(preset, c.rgb), vec3f(0.0), vec3f(1.0));
    return finish(at, mix(c.rgb, graded, strength), c.a);
}

@fragment
fn duotone(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let c = tex(uv_at(at));
    return finish(at, mix(fx.a.rgb, fx.b.rgb, luma(c.rgb)), c.a);
}

@fragment
fn posterize(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let steps = fx.a.x - 1.0;
    let c = tex(uv_at(at));
    return finish(at, floor(c.rgb * steps + 0.5) / steps, c.a);
}

@fragment
fn halftone(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let cell = fx.a.x;
    let uv = uv_at(at);
    let c = tex(uv);
    let p = uv * fx.size / cell;
    let l = luma(tex((floor(p) + 0.5) * cell / fx.size).rgb);
    let radius = sqrt(max(1.0 - l, 0.0)) * 0.72;
    let ink = 1.0 - smoothstep(radius - 0.08, radius + 0.08, length(fract(p) - 0.5));
    return finish(at, mix(vec3f(0.96), c.rgb * 0.7, ink), c.a);
}

@fragment
fn region(@builtin(position) at: vec4f) -> @location(0) vec4f {
    // Left, bottom, right, top.
    let box = fx.a;
    let amount = fx.b.x;
    let pixelate = fx.b.y > 0.5;
    let uv = uv_at(at);
    let c = tex(uv);
    if uv.x < box.x || uv.x > box.z || uv.y < box.y || uv.y > box.w {
        return finish(at, c.rgb, c.a);
    }
    let cell = mix(4.0, 40.0, amount);
    let center = (floor(uv * fx.size / cell) + 0.5) * cell / fx.size;
    if pixelate {
        return finish(at, tex(center).rgb, c.a);
    }
    // Averaging cells gives a wide blur that hides text at any strength.
    var sum = vec3f(0.0);
    for (var x = -2; x <= 2; x++) {
        for (var y = -2; y <= 2; y++) {
            sum += tex(center + vec2f(f32(x), f32(y)) * cell * 0.5 / fx.size).rgb;
        }
    }
    return finish(at, sum / 25.0, c.a);
}

// What a bad connection does to video.
@fragment
fn compression(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let amount = fx.a.x;
    let block = fx.a.y;
    let uv = uv_at(at);
    let px = uv * fx.size;
    let texel = 1.0 / fx.size;
    let c = tex(uv);

    // The average of a block, from four places in it.
    let id = floor(px / block);
    var average = vec3f(0.0);
    for (var x = 0; x < 2; x++) {
        for (var y = 0; y < 2; y++) {
            let inside = vec2f(f32(x), f32(y)) * 0.5 + 0.25;
            average += tex((id + inside) * block * texel).rgb;
        }
    }
    average *= 0.25;

    // Flat areas collapse to their block. Detail survives until it gets bad.
    let detail = length(c.rgb - average);
    let keep = smoothstep(0.06, 0.4, detail) * (1.0 - amount);
    var col = mix(average, c.rgb, keep);

    let levels = mix(40.0, 6.0, amount);
    col = floor(col * levels + 0.5) / levels;

    // Color comes from a grid twice as coarse.
    let coarse = floor(px / (block * 2.0));
    let chroma = tex((coarse + 0.5) * block * 2.0 * texel).rgb;
    col = mix(col, luma(col) + (chroma - luma(chroma)), 0.85 * amount);

    let dx = vec2f(texel.x * 2.0, 0.0);
    let dy = vec2f(0.0, texel.y * 2.0);
    let gx = luma(tex(uv + dx).rgb) - luma(tex(uv - dx).rgb);
    let gy = luma(tex(uv + dy).rgb) - luma(tex(uv - dy).rgb);
    let edge = smoothstep(0.08, 0.5, abs(gx) + abs(gy));
    // Ringing, then specks around edges that change every frame.
    col += (c.rgb - average) * 0.7 * edge * amount;
    col += (hash(px + vec2f(fx.seed * 13.0, fx.seed * 7.0)) - 0.5) * 0.4 * edge * amount;

    // Faint seams between blocks.
    let f = fract(px / block);
    let seam = min(step(f.x, 1.0 / block) + step(f.y, 1.0 / block), 1.0);
    col *= 1.0 - 0.08 * amount * seam;

    // Now and then a block is lost.
    let lost = step(1.0 - 0.012 * amount, hash(id + vec2f(floor(fx.seed / 4.0) * 7.0, 3.0)));
    col = mix(col, vec3f(luma(col)) * 0.85 + vec3f(-0.04, 0.06, 0.0), lost);
    return finish(at, col, c.a);
}

@fragment
fn glitch(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let amount = fx.a.x;
    let blocks = fx.a.y;
    let seed = fx.seed;
    var uv = uv_at(at);
    // It comes in bursts, with clean frames between them.
    let burst = step(1.0 - (0.15 + 0.6 * amount), hash(vec2f(seed, 5.0)));
    if burst > 0.5 {
        let band = floor(uv.y * 24.0);
        let moves = step(1.0 - 0.6 * amount, hash(vec2f(band, seed)));
        uv.x += (hash(vec2f(band, seed + 3.0)) - 0.5) * 0.25 * amount * moves;
        let cell = floor(uv * vec2f(16.0, 9.0));
        if hash(cell + seed) > 1.0 - 0.2 * blocks {
            let jump = vec2f(hash(cell + seed + 1.0), hash(cell + seed + 2.0)) - 0.5;
            uv += jump * 0.12 * blocks;
        }
    }
    let split = vec2f(0.012 * amount * (0.3 + burst), 0.0);
    let c = tex(uv);
    return finish(at, vec3f(tex(uv + split).r, c.g, tex(uv - split).b), c.a);
}

@fragment
fn chromatic_aberration(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let shift = fx.a.xy;
    let uv = uv_at(at);
    let c = tex(uv);
    return finish(at, vec3f(tex(uv + shift).r, c.g, tex(uv - shift).b), c.a);
}

@fragment
fn vhs(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let grain = fx.a.x;
    let bleed = fx.a.y;
    let tracking = fx.a.z;
    let seed = fx.seed;
    var uv = uv_at(at);
    let row = floor(uv.y * fx.size.y);

    // A strip of static drifts up the picture about every 4 seconds. Rows in
    // it tear sideways, and every row wobbles a little.
    let band = 1.0 - smoothstep(0.0, 0.06, abs(uv.y - fract(fx.time * 0.23)));
    uv.x += (hash(vec2f(row, seed)) - 0.5) * 0.03 * tracking * band;
    uv.x += (hash(vec2f(floor(row * 0.25), seed + 7.0)) - 0.5) * 0.003 * tracking;

    // Sharp brightness, smeared color.
    let center = tex(uv);
    let spread = bleed * 6.0 / fx.size.x;
    var blur = vec3f(0.0);
    for (var i = -2; i <= 2; i++) {
        blur += tex(uv + vec2f(f32(i) * spread, 0.0)).rgb;
    }
    blur /= 5.0;
    var col = blur - luma(blur) + luma(center.rgb);
    // Worn tape: less saturated, with lifted blacks.
    col = mix(col, vec3f(luma(col)), 0.2 * bleed);
    col = col * (1.0 - 0.06 * bleed) + 0.06 * bleed;

    let pixel = pixel_at(at);
    let noise = hash(pixel + vec2f(seed * 17.0, seed * 31.0)) - 0.5;
    let static_noise = hash(pixel * 0.5 + vec2f(seed * 3.0)) - 0.5;
    col += noise * grain * 0.25 + static_noise * band * tracking * 0.7;
    return finish(at, col, center.a);
}

@fragment
fn film(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let sepia = fx.a.x;
    let scratches = fx.a.y;
    let flicker = fx.a.z;
    let jitter = fx.a.w;
    let seed = fx.seed;
    let still = uv_at(at);
    // The whole picture moves a little with each frame.
    let drift = vec2f(hash(vec2f(seed, 1.0)), hash(vec2f(seed, 2.0))) - 0.5;
    let uv = still + drift * 0.012 * jitter;
    let c = tex(uv);
    var col = mix(c.rgb, luma(c.rgb) * vec3f(1.2, 1.0, 0.78), sepia);

    // Up to three upright scratches that last a few frames.
    var scratch = 0.0;
    for (var i = 0; i < 3; i++) {
        let n = f32(i);
        let life = floor(seed / 5.0) + n * 13.0;
        let x = hash(vec2f(life, n));
        let shows = step(1.0 - 0.7 * scratches, hash(vec2f(life, n + 7.0)));
        scratch += shows * (1.0 - smoothstep(0.0, 1.5 / fx.size.x, abs(uv.x - x)));
    }
    col = mix(col, vec3f(0.92), clamp(scratch, 0.0, 1.0) * 0.8);
    let dust = step(1.0 - 0.004 * scratches, hash(floor(uv * fx.size / 3.0) + seed));
    col = mix(col, vec3f(0.08), dust);
    col *= 1.0 - flicker * 0.18 * hash(vec2f(seed, 4.0));
    return finish(at, col * darker_corners(still, 0.7), c.a);
}

@fragment
fn crt(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let intensity = fx.a.x;
    let tint = fx.a.y;
    // A fixed number of lines, whatever the size of the picture.
    let lines = 270.0;
    let uv = uv_at(at);
    let c = tex(uv);
    var col = mix(c.rgb, luma(c.rgb) * vec3f(0.25, 1.0, 0.4), tint);
    let scan = 0.5 + 0.5 * sin(uv.y * lines * 6.28318);
    col *= 1.0 - intensity * 0.65 * (1.0 - scan);
    col *= darker_corners(uv, intensity * 0.9);
    col *= 1.0 - intensity * 0.05 * hash(vec2f(fx.seed, 3.0));
    return finish(at, col, c.a);
}

// Camera shake, and a zoom that jumps in on each beat.
@fragment
fn motion(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let shake = fx.a.x;
    let speed = fx.a.y;
    let pulse = fx.a.z;
    let rate = fx.a.w;
    let t = fx.time;
    let f = mix(2.0, 14.0, speed);
    let offset = 0.015 * shake * vec2f(
        sin(t * f * 1.3) + 0.5 * sin(t * f * 3.1),
        cos(t * f * 1.7) + 0.5 * sin(t * f * 2.3),
    );
    let turn = sin(t * f * 0.9) * 0.012 * shake;
    let zoom = 1.0 + pulse * 0.15 * exp(-fract(t * rate) * 6.0) + 0.04 * shake;
    let shape = vec2f(fx.size.x / fx.size.y, 1.0);
    let p = mat2x2f(cos(turn), -sin(turn), sin(turn), cos(turn)) * ((uv_at(at) - 0.5) * shape);
    let c = tex(p / shape / zoom + 0.5 + offset);
    return finish(at, c.rgb, c.a);
}

// The average along a line, with less of what is further away.
fn blur_along(uv: vec2f, direction: vec2f, reach: f32) -> vec4f {
    // Beyond this many times `reach` there is next to nothing left.
    let steps = 24;
    let step_size = max(reach * 2.5 / f32(steps), 0.0001);
    var sum = vec4f(0.0);
    var weights = 0.0;
    for (var i = -steps; i <= steps; i++) {
        let far = f32(i) * step_size;
        let weight = exp(-0.5 * (far / max(reach, 0.0001)) * (far / max(reach, 0.0001)));
        let at = uv + direction * far / fx.size;
        sum += textureSampleLevel(source, smooth_sampler, vec2f(at.x, 1.0 - at.y), 0.0) * weight;
        weights += weight;
    }
    return sum / weights;
}

// Follows the CSS filters of the original app.
@fragment
fn backdrop(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let mode = u32(fx.a.x);
    let amount = fx.a.y;
    let uv = uv_at(at);
    if mode == 3u {
        let direction = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), fx.pass_number < 0.5);
        return blur_along(uv, direction, fx.a.z);
    }
    let c = tex(uv);
    let gray = vec3f(dot(c.rgb, vec3f(0.2126, 0.7152, 0.0722)));
    var col = c.rgb;
    switch mode {
        case 0u: { col = clamp(mix(gray, col, 1.0 - 0.7 * amount), vec3f(0.0), vec3f(1.0)) * (1.0 - 0.35 * amount); }
        case 1u: { col = mix(col, gray, amount); }
        case 2u: { col *= 1.0 - 0.7 * amount; }
        default: { col = mix(col, col * fx.b.rgb, 0.6 * amount); }
    }
    return finish(at, col, c.a);
}

@fragment
fn letterbox(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let ratio = fx.a.x;
    let uv = uv_at(at);
    let c = tex(uv);
    let shape = fx.size.x / fx.size.y;
    let tall = 0.5 * (1.0 - shape / ratio);
    let wide = 0.5 * (1.0 - ratio / shape);
    let bar = select(
        uv.x <= wide || uv.x >= 1.0 - wide,
        uv.y <= tall || uv.y >= 1.0 - tall,
        ratio > shape,
    );
    if bar {
        return finish(at, vec3f(0.0), 1.0);
    }
    return finish(at, c.rgb, c.a);
}

// Blue and red difference, in which a color keeps its place however bright it is.
fn chroma_of(c: vec3f) -> vec2f {
    let y = dot(c, vec3f(0.2126, 0.7152, 0.0722));
    return vec2f(c.b - y, c.r - y) / vec2f(1.8556, 1.5748);
}

// Follows FFmpeg's chromakey filter, which the original exports with. Its
// preview used the same settings but removed less. FFmpeg turns the key into a
// color difference by another standard than the video, which puts it a little
// way off from itself. Here it is exactly the color that was chosen.
@fragment
fn chroma_key(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let key = chroma_of(fx.a.rgb);
    let similarity = fx.b.x;
    let softness = fx.b.y;
    let uv = uv_at(at);
    let c = tex(uv);
    // Looking around evens out noise and the coarse color of video.
    var far = 0.0;
    for (var x = -1; x <= 1; x++) {
        for (var y = -1; y <= 1; y++) {
            let near = tex(uv + vec2f(f32(x), f32(y)) / fx.size).rgb;
            far += distance(chroma_of(near), key);
        }
    }
    // Video stores color differences in 224 of 255 steps.
    far *= 224.0 / 255.0 / 9.0 / sqrt(2.0);
    let kept = clamp((far - similarity) / max(softness, 0.0001), 0.0, 1.0);
    return finish(at, c.rgb, c.a * kept);
}
