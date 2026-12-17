/**
 * Minimal WebGL2 pipeline for per-clip fragment-shader effects.
 *
 * The model is deliberately small: every effect is one fragment shader that
 * reads `u_tex` and writes `outColor`. Passes run in order; intermediate
 * results ping-pong between two framebuffer textures and the last pass draws
 * straight to the canvas. Effects never see each other, they only see the
 * previous pass's pixels, which keeps each shader independent and testable.
 *
 * Coordinates: video frames are uploaded with UNPACK_FLIP_Y so texture (0,0)
 * is the bottom-left of the picture, matching GL's framebuffer orientation.
 * Intermediate framebuffers inherit that orientation, so shaders can treat
 * `v_uv` as "0..1, y up" throughout and the canvas comes out the right way up.
 */

export interface PassContext {
  /** Playback time of the frame being rendered, in seconds. */
  time: number;
  /** Output size of this pass in pixels. */
  width: number;
  height: number;
}

export interface GlPass {
  /** Fragment shader body (GLSL ES 3.00). See EFFECT_PRELUDE for what is in scope. */
  fragmentSource: string;
  /** Called once per render with a resolver for uniform locations. */
  setUniforms: (gl: WebGL2RenderingContext, uniform: (name: string) => WebGLUniformLocation | null, ctx: PassContext) => void;
  /**
   * 0..1 crossfade between the pass input (0) and its output (1). Applied by
   * the pipeline wrapper around the shader's main(). Default 1.
   */
  envelope?: number;
}

/** Everything every effect shader gets for free. Effects append `void main()`. */
export const EFFECT_PRELUDE = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform vec2 u_resolution;
uniform float u_time;
in vec2 v_uv;
out vec4 outColor;

// Deterministic 2D hash in [0,1). Effects that animate (grain, flicker,
// tracking) must seed this from u_time, never from wall-clock time, so the
// preview and the offline bake produce the same pixels for the same frame.
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
// Quantize time to a 30 Hz grid so sub-frame differences between the
// preview's playback clock and the bake's exact frame times do not change
// the noise pattern.
float frameSeed() { return floor(u_time * 30.0); }
float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
`;

const VERTEX_SOURCE = `#version 300 es
out vec2 v_uv;
void main() {
  // Full-screen triangle: three vertices cover clip space with no index buffer.
  vec2 pos = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  v_uv = pos;
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}
`;

const PASSTHROUGH_SOURCE = `void main() { outColor = texture(u_tex, v_uv); }`;

/**
 * Wrap an effect's main() so the pipeline can crossfade it by u_envelope.
 * The effect keeps writing outColor; the wrapper mixes with the untouched
 * input afterwards.
 */
const ENVELOPE_WRAPPER = `
uniform float u_envelope;
void main() {
  effectMain();
  if (u_envelope < 1.0) outColor = mix(texture(u_tex, v_uv), outColor, u_envelope);
}
`;
export function wrapWithEnvelope(fragmentSource: string): string {
  const body = fragmentSource.replace(/void\s+main\s*\(\s*\)/, "void effectMain()");
  if (body === fragmentSource) throw new Error("Effect shader has no main()");
  return body + ENVELOPE_WRAPPER;
}

interface CompiledPass {
  program: WebGLProgram;
  locations: Map<string, WebGLUniformLocation | null>;
  pass: GlPass;
}

export interface GlPipeline {
  readonly gl: WebGL2RenderingContext;
  /** Upload a frame source and run the passes, drawing the result to the canvas. */
  render: (source: TexImageSource, passes: GlPass[], ctx: Omit<PassContext, "width" | "height">) => void;
  /** Resize the canvas backing store and the intermediate targets. */
  resize: (width: number, height: number) => void;
  /**
   * Free GL resources. Pass `loseContext` only for throwaway canvases (the
   * bake): a canvas keeps one WebGL context for its lifetime, so losing it on
   * a canvas that will be rendered to again (the preview, which React can
   * mount twice in strict mode) leaves every later compile failing.
   */
  destroy: (opts?: { loseContext?: boolean }) => void;
}

export function createGlPipeline(canvas: HTMLCanvasElement | OffscreenCanvas): GlPipeline {
  const maybeGl = canvas.getContext("webgl2", {
    // Effects write straight (non-premultiplied) alpha so chroma-keyed pixels
    // composite over the preview backdrop the same way the CSS video does.
    premultipliedAlpha: false,
    alpha: true,
    antialias: false,
    preserveDrawingBuffer: false,
  }) as WebGL2RenderingContext | null;
  if (!maybeGl) throw new Error("WebGL2 is not available");
  // Hoisted function declarations below do not see the null check, so bind once.
  const gl: WebGL2RenderingContext = maybeGl;

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);

  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SOURCE);
  const programCache = new Map<string, CompiledPass>();

  function getCompiled(pass: GlPass): CompiledPass {
    let compiled = programCache.get(pass.fragmentSource);
    if (compiled) {
      compiled.pass = pass;
      return compiled;
    }
    const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, EFFECT_PRELUDE + wrapWithEnvelope(pass.fragmentSource));
    const program = gl.createProgram();
    if (!program) throw new Error("Could not create WebGL program");
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program);
    gl.deleteShader(fragmentShader);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error(`Shader link failed: ${log}`);
    }
    compiled = { program, locations: new Map(), pass };
    programCache.set(pass.fragmentSource, compiled);
    return compiled;
  }

  const passthrough: GlPass = { fragmentSource: PASSTHROUGH_SOURCE, setUniforms: () => {} };

  // Source texture (the uploaded video frame) plus two ping-pong targets.
  const sourceTexture = createTexture(gl);
  const targets = [createTarget(gl), createTarget(gl)];
  let width = 0;
  let height = 0;

  function resize(w: number, h: number) {
    if (w === width && h === height) return;
    width = w;
    height = h;
    canvas.width = w;
    canvas.height = h;
    for (const t of targets) {
      gl.bindTexture(gl.TEXTURE_2D, t.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  function render(source: TexImageSource, passes: GlPass[], ctx: Omit<PassContext, "width" | "height">) {
    if (width === 0 || height === 0) return;
    const chain = passes.length > 0 ? passes : [passthrough];

    gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.viewport(0, 0, width, height);

    let input = sourceTexture;
    for (let i = 0; i < chain.length; i++) {
      const isLast = i === chain.length - 1;
      const target = targets[i % 2];
      gl.bindFramebuffer(gl.FRAMEBUFFER, isLast ? null : target.framebuffer);

      const compiled = getCompiled(chain[i]);
      gl.useProgram(compiled.program);
      const uniform = (name: string) => {
        if (!compiled.locations.has(name)) {
          compiled.locations.set(name, gl.getUniformLocation(compiled.program, name));
        }
        return compiled.locations.get(name) ?? null;
      };
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, input);
      gl.uniform1i(uniform("u_tex"), 0);
      gl.uniform2f(uniform("u_resolution"), width, height);
      gl.uniform1f(uniform("u_time"), ctx.time);
      gl.uniform1f(uniform("u_envelope"), chain[i].envelope ?? 1);
      chain[i].setUniforms(gl, uniform, { ...ctx, width, height });

      gl.drawArrays(gl.TRIANGLES, 0, 3);
      input = target.texture;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function destroy(opts?: { loseContext?: boolean }) {
    for (const c of programCache.values()) gl.deleteProgram(c.program);
    programCache.clear();
    gl.deleteShader(vertexShader);
    gl.deleteTexture(sourceTexture);
    for (const t of targets) {
      gl.deleteFramebuffer(t.framebuffer);
      gl.deleteTexture(t.texture);
    }
    gl.deleteVertexArray(vao);
    if (opts?.loseContext) gl.getExtension("WEBGL_lose_context")?.loseContext();
  }

  return { gl, render, resize, destroy };
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("Could not create shader");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Shader compile failed: ${log}`);
  }
  return shader;
}

function createTexture(gl: WebGL2RenderingContext): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error("Could not create texture");
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return tex;
}

function createTarget(gl: WebGL2RenderingContext): { framebuffer: WebGLFramebuffer; texture: WebGLTexture } {
  const texture = createTexture(gl);
  const framebuffer = gl.createFramebuffer();
  if (!framebuffer) throw new Error("Could not create framebuffer");
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { framebuffer, texture };
}
