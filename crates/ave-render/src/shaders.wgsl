// Colors are premultiplied by transparency and kept in the same nonlinear space
// as the video, which is how browsers and FFmpeg blend them.

// ---------------------------------------------------------------- picture

struct Picture {
    // Canvas pixel to source position (0..1): x' = dot(row.xyz, (x, y, 1)).
    to_source_x: vec4f,
    to_source_y: vec4f,
    // Rows turning (y, u, v, 1) as stored into red, green and blue.
    to_red: vec4f,
    to_green: vec4f,
    to_blue: vec4f,
    // Source pixels covered by one canvas pixel, along each source axis.
    footprint: vec2f,
    // Shift from brightness to color sample positions, in color pixels.
    chroma_shift: vec2f,
    // 0 planar, 1 semi-planar, 2 RGBA, 3 RGBA multiplied by its transparency,
    // 4 the same with nothing around it, where the others repeat their edges.
    storage: u32,
    opacity: f32,
}

@group(0) @binding(0) var<uniform> picture: Picture;
@group(1) @binding(0) var plane0: texture_2d<f32>;
@group(1) @binding(1) var plane1: texture_2d<f32>;
@group(1) @binding(2) var plane2: texture_2d<f32>;

// Cubic filter with the same sharpness as FFmpeg's default scaler.
fn cubic(distance: f32) -> f32 {
    let x = abs(distance);
    if x < 1.0 {
        return (1.4 * x - 2.4) * x * x + 1.0;
    }
    if x < 2.0 {
        return ((-0.6 * x + 3.0) * x - 4.8) * x + 2.4;
    }
    return 0.0;
}

// Reads around `position` (in pixels). When shrinking, the filter widens to
// cover every source pixel, so detail is averaged instead of flickering.
fn resample(plane: texture_2d<f32>, position: vec2f, footprint: vec2f, storage: u32) -> vec4f {
    let last = vec2i(textureDimensions(plane)) - 1;
    let width = clamp(footprint, vec2f(1.0), vec2f(16.0));
    let center = position - 0.5;
    let first = vec2i(ceil(center - 2.0 * width));
    let end = vec2i(floor(center + 2.0 * width));
    var sum = vec4f(0.0);
    var total = 0.0;
    for (var y = first.y; y <= end.y; y++) {
        let wy = cubic((f32(y) - center.y) / width.y);
        if wy == 0.0 { continue; }
        for (var x = first.x; x <= end.x; x++) {
            let w = wy * cubic((f32(x) - center.x) / width.x);
            if w == 0.0 { continue; }
            total += w;
            let at = clamp(vec2i(x, y), vec2i(0), last);
            if storage == 4u && any(at != vec2i(x, y)) { continue; }
            let c = textureLoad(plane, at, 0);
            sum += w * select(c, vec4f(c.rgb * c.a, c.a), storage == 2u);
        }
    }
    return sum / total;
}

@fragment
fn draw_picture(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let p = vec3f(at.xy, 1.0);
    let source = vec2f(dot(picture.to_source_x.xyz, p), dot(picture.to_source_y.xyz, p));
    let size = vec2f(textureDimensions(plane0));
    let first = resample(plane0, source * size, picture.footprint, picture.storage);
    if picture.storage >= 2u {
        let alpha = clamp(first.a, 0.0, 1.0);
        return vec4f(clamp(first.rgb, vec3f(0.0), vec3f(alpha)), alpha) * picture.opacity;
    }
    let chroma_size = vec2f(textureDimensions(plane1));
    // Half of the brightness plane, rounded up for odd sizes.
    let chroma_at = source * size * 0.5 + picture.chroma_shift;
    let chroma_footprint = picture.footprint * chroma_size / size;
    var uv = resample(plane1, chroma_at, chroma_footprint, 1u).rg;
    if picture.storage == 0u {
        uv.y = resample(plane2, chroma_at, chroma_footprint, 0u).r;
    }
    let yuv = vec4f(first.r, uv, 1.0);
    let color = vec3f(
        dot(picture.to_red, yuv),
        dot(picture.to_green, yuv),
        dot(picture.to_blue, yuv),
    );
    return vec4f(color, 1.0) * picture.opacity;
}

// ------------------------------------------------------------- transition

struct Transition {
    size: vec2f,
    // 0 at the first clip, 1 at the second.
    progress: f32,
    kind: u32,
}

@group(0) @binding(0) var<uniform> transition: Transition;
@group(1) @binding(0) var from_clip: texture_2d<f32>;
@group(1) @binding(1) var to_clip: texture_2d<f32>;

const BLACK = vec4f(0.0, 0.0, 0.0, 1.0);

// These follow FFmpeg's xfade filter, which the original app exports with.
@fragment
fn draw_transition(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let p = floor(at.xy);
    let i = vec2i(p);
    let size = transition.size;
    let full = vec2i(size);
    let left = 1.0 - transition.progress;
    let a = textureLoad(from_clip, i, 0);
    let b = textureLoad(to_clip, i, 0);
    switch transition.kind {
        // Crossfade
        case 0u: { return mix(b, a, left); }
        // Fade through black
        case 1u: {
            let leaving = mix(BLACK, a, smoothstep(0.8, 1.0, left));
            let arriving = mix(b, BLACK, smoothstep(0.2, 1.0, left));
            return mix(arriving, leaving, left);
        }
        // Wipes: left, right, up, down
        case 2u: { return select(a, b, p.x > trunc(size.x * left)); }
        case 3u: { return select(b, a, p.x > trunc(size.x * (1.0 - left))); }
        case 4u: { return select(a, b, p.y > trunc(size.y * left)); }
        case 5u: { return select(b, a, p.y > trunc(size.y * (1.0 - left))); }
        // Slides: left, right, up, down
        case 6u: { return slide(i, vec2i(i32(trunc(-left * size.x)), 0), full); }
        case 7u: { return slide(i, vec2i(i32(trunc(left * size.x)), 0), full); }
        case 8u: { return slide(i, vec2i(0, i32(trunc(-left * size.y))), full); }
        case 9u: { return slide(i, vec2i(0, i32(trunc(left * size.y))), full); }
        // Circle closing on the first clip, then opening on the second
        case 10u: {
            let radius = pow(2.0 * abs(left - 0.5), 3.0) * length(trunc(size / 2.0));
            let inside = length(p - trunc(size / 2.0)) <= radius;
            return select(BLACK, select(b, a, left >= 0.5), inside);
        }
        // Squeeze the first clip away vertically
        default: {
            let y = 0.5 + (p.y / size.y - 0.5) / max(left, 1e-6);
            if y < 0.0 || y > 1.0 { return b; }
            return textureLoad(from_clip, vec2i(i.x, i32(round(y * (size.y - 1.0)))), 0);
        }
    }
}

fn slide(i: vec2i, shift: vec2i, size: vec2i) -> vec4f {
    let moved = i + shift;
    let wrapped = (moved + size) % size;
    let in_second = all(moved >= vec2i(0)) && all(moved < size);
    if in_second {
        return textureLoad(to_clip, wrapped, 0);
    }
    return textureLoad(from_clip, wrapped, 0);
}

// ----------------------------------------------------------------- output

@group(0) @binding(0) var canvas: texture_2d<f32>;

// Over black, in BT.709. Colors outside the normal range are kept: sharp edges
// in video have them, and limiting red, green and blue would change brightness.
fn canvas_at(i: vec2i) -> vec3f {
    let last = vec2i(textureDimensions(canvas)) - 1;
    return textureLoad(canvas, clamp(i, vec2i(0), last), 0).rgb;
}

const LUMA = vec3f(0.2126, 0.7152, 0.0722);

@fragment
fn write_luma(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let y = dot(canvas_at(vec2i(at.xy)), LUMA);
    return vec4f((16.0 + 219.0 * y) / 255.0, 0.0, 0.0, 1.0);
}

@fragment
fn write_chroma(@builtin(position) at: vec4f) -> @location(0) vec4f {
    // Color samples line up with even columns and sit between rows. The small
    // negative weights keep colors about as sharp as they were in the source.
    let i = vec2i(at.xy) * 2;
    var across = array(-1.0, 0.0, 9.0, 16.0, 9.0, 0.0, -1.0);
    var color = vec3f(0.0);
    for (var y = 0; y < 2; y++) {
        for (var x = 0; x < 7; x++) {
            if across[x] != 0.0 {
                color += across[x] * canvas_at(i + vec2i(x - 3, y));
            }
        }
    }
    color /= 64.0;
    let y = dot(color, LUMA);
    let u = (color.b - y) / 1.8556;
    let v = (color.r - y) / 1.5748;
    return vec4f((128.0 + 224.0 * vec2f(u, v)) / 255.0, 0.0, 1.0);
}

// For windows: the toolkit shows full-range BT.601 video in a Display P3
// window, so colors are turned into that first to look as they should.

fn to_linear(c: vec3f) -> vec3f {
    return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045));
}

fn from_linear(c: vec3f) -> vec3f {
    let curve = 1.055 * pow(max(c, vec3f(0.0)), vec3f(1.0 / 2.4)) - 0.055;
    return select(curve, c * 12.92, c <= vec3f(0.0031308));
}

const TO_P3 = mat3x3f(
    0.8224621, 0.0331941, 0.0170827,
    0.1775380, 0.9668058, 0.0723974,
    0.0, 0.0, 0.9105199,
);

fn on_screen(i: vec2i) -> vec3f {
    let color = clamp(canvas_at(i), vec3f(0.0), vec3f(1.0));
    return from_linear(TO_P3 * to_linear(color));
}

const SCREEN_LUMA = vec3f(0.299, 0.587, 0.114);

@fragment
fn screen_luma(@builtin(position) at: vec4f) -> @location(0) vec4f {
    return vec4f(dot(on_screen(vec2i(at.xy)), SCREEN_LUMA), 0.0, 0.0, 1.0);
}

@fragment
fn screen_chroma(@builtin(position) at: vec4f) -> @location(0) vec4f {
    let i = vec2i(at.xy) * 2;
    let color = 0.25 * (on_screen(i) + on_screen(i + vec2i(1, 0))
        + on_screen(i + vec2i(0, 1)) + on_screen(i + vec2i(1, 1)));
    let y = dot(color, SCREEN_LUMA);
    // The toolkit takes one half as no color, not 128/255.
    return vec4f(0.5 + (color.b - y) / 1.772, 0.5 + (color.r - y) / 1.402, 0.0, 1.0);
}
