import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TransitFieldLayer } from "../transit-field-layer";

/** What MapLibre hands a custom layer, as far as the field reads it. */
const projected = (matrix: Float32Array) =>
  ({ defaultProjectionData: { fallbackMatrix: matrix } }) as never;
const PROJECTION = projected(new Float32Array(16));

class FakeWebGL2RenderingContext {
  readonly VERTEX_SHADER = 1;
  readonly FRAGMENT_SHADER = 2;
  readonly COMPILE_STATUS = 3;
  readonly LINK_STATUS = 4;
  readonly ARRAY_BUFFER = 5;
  readonly STATIC_DRAW = 6;
  readonly DYNAMIC_DRAW = 7;
  readonly FLOAT = 8;
  readonly FRAMEBUFFER = 9;
  readonly TEXTURE_2D = 10;
  readonly TEXTURE_MIN_FILTER = 11;
  readonly TEXTURE_MAG_FILTER = 12;
  readonly TEXTURE_WRAP_S = 13;
  readonly TEXTURE_WRAP_T = 14;
  readonly NEAREST = 15;
  readonly CLAMP_TO_EDGE = 16;
  readonly R32F = 17;
  readonly RED = 18;
  readonly COLOR_ATTACHMENT0 = 19;
  readonly FRAMEBUFFER_COMPLETE = 20;
  readonly FRAMEBUFFER_BINDING = 21;
  readonly VIEWPORT = 22;
  readonly DEPTH_TEST = 23;
  readonly BLEND = 24;
  readonly BLEND_EQUATION_RGB = 25;
  readonly BLEND_EQUATION_ALPHA = 26;
  readonly BLEND_SRC_RGB = 27;
  readonly BLEND_DST_RGB = 28;
  readonly BLEND_SRC_ALPHA = 29;
  readonly BLEND_DST_ALPHA = 30;
  readonly CURRENT_PROGRAM = 31;
  readonly VERTEX_ARRAY_BINDING = 32;
  readonly ARRAY_BUFFER_BINDING = 33;
  readonly ACTIVE_TEXTURE = 34;
  readonly TEXTURE_BINDING_2D = 35;
  readonly COLOR_CLEAR_VALUE = 36;
  readonly COLOR_BUFFER_BIT = 37;
  readonly MAX = 38;
  readonly ONE = 39;
  readonly FUNC_ADD = 40;
  readonly ONE_MINUS_SRC_ALPHA = 41;
  readonly TEXTURE0 = 42;
  readonly TRIANGLES = 43;
  readonly SCISSOR_TEST = 44;
  readonly COLOR_WRITEMASK = 45;

  readonly ANY_SAMPLES_PASSED = 46;
  readonly QUERY_RESULT_AVAILABLE = 47;
  readonly QUERY_RESULT = 48;
  queries: { available: boolean; result: boolean }[] = [];
  createQuery() {
    const query = { available: false, result: false };
    this.queries.push(query);
    return query;
  }
  beginQuery() {}
  endQuery() {}
  deleteQuery() {}
  getQueryParameter(query: { available: boolean; result: boolean }, parameter: number) {
    return parameter === this.QUERY_RESULT_AVAILABLE ? query.available : query.result;
  }
  drawingBufferWidth = 320;
  drawingBufferHeight = 200;
  bufferDataCalls = 0;
  deleted = { programs: 0, buffers: 0, vaos: 0, framebuffers: 0, textures: 0 };
  private sequence = 0;
  private enabled = new Set<number>([this.DEPTH_TEST, this.SCISSOR_TEST]);
  private state = new Map<number, unknown>([
    [this.FRAMEBUFFER_BINDING, { prior: "framebuffer" }],
    [this.VIEWPORT, new Int32Array([7, 8, 90, 100])],
    [this.BLEND_EQUATION_RGB, this.FUNC_ADD],
    [this.BLEND_EQUATION_ALPHA, this.FUNC_ADD],
    [this.BLEND_SRC_RGB, 101],
    [this.BLEND_DST_RGB, 102],
    [this.BLEND_SRC_ALPHA, 103],
    [this.BLEND_DST_ALPHA, 104],
    [this.CURRENT_PROGRAM, { prior: "program" }],
    [this.VERTEX_ARRAY_BINDING, { prior: "vao" }],
    [this.ARRAY_BUFFER_BINDING, { prior: "buffer" }],
    [this.ACTIVE_TEXTURE, 77],
    [this.TEXTURE_BINDING_2D, { prior: "texture" }],
    [this.COLOR_CLEAR_VALUE, new Float32Array([0.1, 0.2, 0.3, 0.4])],
    [this.COLOR_WRITEMASK, [false, true, false, true]],
  ]);

  snapshot() {
    return {
      framebuffer: this.state.get(this.FRAMEBUFFER_BINDING),
      viewport: Array.from(this.state.get(this.VIEWPORT) as Int32Array),
      depth: this.isEnabled(this.DEPTH_TEST),
      blend: this.isEnabled(this.BLEND),
      equations: [
        this.state.get(this.BLEND_EQUATION_RGB),
        this.state.get(this.BLEND_EQUATION_ALPHA),
      ],
      funcs: [
        this.state.get(this.BLEND_SRC_RGB),
        this.state.get(this.BLEND_DST_RGB),
        this.state.get(this.BLEND_SRC_ALPHA),
        this.state.get(this.BLEND_DST_ALPHA),
      ],
      program: this.state.get(this.CURRENT_PROGRAM),
      vao: this.state.get(this.VERTEX_ARRAY_BINDING),
      buffer: this.state.get(this.ARRAY_BUFFER_BINDING),
      activeTexture: this.state.get(this.ACTIVE_TEXTURE),
      texture: this.state.get(this.TEXTURE_BINDING_2D),
      clearColor: Array.from(this.state.get(this.COLOR_CLEAR_VALUE) as Float32Array),
      scissor: this.isEnabled(this.SCISSOR_TEST),
      colorMask: this.state.get(this.COLOR_WRITEMASK),
    };
  }

  private object(kind: string) {
    return { kind, id: ++this.sequence };
  }
  getExtension() {
    return {};
  }
  createShader() {
    return this.object("shader");
  }
  shaderSource() {}
  compileShader() {}
  getShaderParameter() {
    return true;
  }
  getShaderInfoLog() {
    return "";
  }
  deleteShader() {}
  createProgram() {
    return this.object("program");
  }
  attachShader() {}
  linkProgram() {}
  getProgramParameter() {
    return true;
  }
  getProgramInfoLog() {
    return "";
  }
  createBuffer() {
    return this.object("buffer");
  }
  createVertexArray() {
    return this.object("vao");
  }
  createFramebuffer() {
    return this.object("framebuffer");
  }
  createTexture() {
    return this.object("texture");
  }
  bindVertexArray(value: unknown) {
    this.state.set(this.VERTEX_ARRAY_BINDING, value);
  }
  bindBuffer(_target: number, value: unknown) {
    this.state.set(this.ARRAY_BUFFER_BINDING, value);
  }
  bufferData() {
    this.bufferDataCalls += 1;
  }
  enableVertexAttribArray() {}
  vertexAttribPointer() {}
  vertexAttribDivisor() {}
  bindTexture(_target: number, value: unknown) {
    this.state.set(this.TEXTURE_BINDING_2D, value);
  }
  texParameteri() {}
  texImage2D() {}
  bindFramebuffer(_target: number, value: unknown) {
    this.state.set(this.FRAMEBUFFER_BINDING, value);
  }
  framebufferTexture2D() {}
  checkFramebufferStatus() {
    return this.FRAMEBUFFER_COMPLETE;
  }
  getParameter(parameter: number) {
    return this.state.get(parameter);
  }
  isEnabled(capability: number) {
    return this.enabled.has(capability);
  }
  enable(capability: number) {
    this.enabled.add(capability);
  }
  disable(capability: number) {
    this.enabled.delete(capability);
  }
  viewport(x: number, y: number, width: number, height: number) {
    this.state.set(this.VIEWPORT, new Int32Array([x, y, width, height]));
  }
  blendEquation(value: number) {
    this.state.set(this.BLEND_EQUATION_RGB, value);
    this.state.set(this.BLEND_EQUATION_ALPHA, value);
  }
  blendEquationSeparate(rgb: number, alpha: number) {
    this.state.set(this.BLEND_EQUATION_RGB, rgb);
    this.state.set(this.BLEND_EQUATION_ALPHA, alpha);
  }
  blendFunc(source: number, destination: number) {
    this.blendFuncSeparate(source, destination, source, destination);
  }
  blendFuncSeparate(
    sourceRgb: number,
    destinationRgb: number,
    sourceAlpha: number,
    destinationAlpha: number,
  ) {
    this.state.set(this.BLEND_SRC_RGB, sourceRgb);
    this.state.set(this.BLEND_DST_RGB, destinationRgb);
    this.state.set(this.BLEND_SRC_ALPHA, sourceAlpha);
    this.state.set(this.BLEND_DST_ALPHA, destinationAlpha);
  }
  clearColor(red: number, green: number, blue: number, alpha: number) {
    this.state.set(this.COLOR_CLEAR_VALUE, new Float32Array([red, green, blue, alpha]));
  }
  clear() {}
  colorMask(red: boolean, green: boolean, blue: boolean, alpha: boolean) {
    this.state.set(this.COLOR_WRITEMASK, [red, green, blue, alpha]);
  }
  useProgram(value: unknown) {
    this.state.set(this.CURRENT_PROGRAM, value);
  }
  getUniformLocation() {
    return {};
  }
  uniformMatrix4fv() {}
  uniform1i() {}
  uniform1f() {}
  uniform1fv() {}
  drawArraysInstanced() {}
  activeTexture(value: number) {
    this.state.set(this.ACTIVE_TEXTURE, value);
  }
  drawArrays() {}
  deleteProgram() {
    this.deleted.programs += 1;
  }
  deleteBuffer() {
    this.deleted.buffers += 1;
  }
  deleteVertexArray() {
    this.deleted.vaos += 1;
  }
  deleteFramebuffer() {
    this.deleted.framebuffers += 1;
  }
  deleteTexture() {
    this.deleted.textures += 1;
  }
}

describe("TransitFieldLayer WebGL lifecycle", () => {
  beforeEach(() => {
    vi.stubGlobal("WebGL2RenderingContext", FakeWebGL2RenderingContext);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("places seeds with the matrix for the 0 to 1 square, not the one for pixels", () => {
    const gl = new FakeWebGL2RenderingContext();
    const uniformMatrix = vi.spyOn(gl, "uniformMatrix4fv");
    const layer = new TransitFieldLayer({
      id: "field",
      seeds: [{ lng: 13.4, lat: 52.5, arrivalSeconds: 0 }],
      thresholdsMinutes: [15],
    });
    layer.onAdd({ triggerRepaint: vi.fn() } as never, gl as never);
    const unitSquare = new Float32Array(16).fill(1);
    layer.prerender(
      gl as never,
      {
        modelViewProjectionMatrix: new Float32Array(16).fill(2),
        defaultProjectionData: { fallbackMatrix: unitSquare },
      } as never,
    );
    expect(uniformMatrix.mock.lastCall?.at(-1)).toEqual(unitSquare);
  });

  it("uploads only changed instances, restores state, and releases owned resources", () => {
    const gl = new FakeWebGL2RenderingContext();
    const initialState = gl.snapshot();
    const map = { triggerRepaint: vi.fn() };
    const layer = new TransitFieldLayer({
      id: "field",
      seeds: [{ lng: 13.4, lat: 52.5, arrivalSeconds: 0 }],
      thresholdsMinutes: [15, 30],
    });
    layer.onAdd(map as never, gl as never);
    const afterStaticUpload = gl.bufferDataCalls;
    const args = PROJECTION;

    layer.prerender(gl as never, args);
    expect(gl.bufferDataCalls).toBe(afterStaticUpload + 1);
    expect(gl.snapshot()).toEqual(initialState);
    layer.prerender(gl as never, args);
    expect(gl.bufferDataCalls).toBe(afterStaticUpload + 1);

    layer.setData([{ lng: 13.5, lat: 52.6, arrivalSeconds: 60 }], [30]);
    expect(map.triggerRepaint).toHaveBeenCalledOnce();
    layer.prerender(gl as never, args);
    expect(gl.bufferDataCalls).toBe(afterStaticUpload + 2);
    layer.render(gl as never);
    expect(gl.snapshot()).toEqual(initialState);

    layer.onRemove(map as never, gl as never);
    expect(gl.deleted).toEqual({
      programs: 2,
      buffers: 2,
      vaos: 2,
      framebuffers: 1,
      textures: 1,
    });
  });
  it("saves and restores around a frame on a lost context, whose parameters are all null", () => {
    const gl = new FakeWebGL2RenderingContext();
    const layer = new TransitFieldLayer({
      id: "field",
      seeds: [{ lng: 13.4, lat: 52.5, arrivalSeconds: 0 }],
      thresholdsMinutes: [15, 30],
    });
    layer.onAdd({ triggerRepaint: vi.fn() } as never, gl as never);
    vi.spyOn(gl, "getParameter").mockReturnValue(null);
    const viewport = vi.spyOn(gl, "viewport");
    const clearColor = vi.spyOn(gl, "clearColor");
    const args = PROJECTION;

    expect(() => layer.prerender(gl as never, args)).not.toThrow();
    expect(() => layer.render(gl as never)).not.toThrow();
    // Nothing is restored from a null reading, so no call receives a missing value.
    expect([...viewport.mock.calls, ...clearColor.mock.calls].flat().every(Number.isFinite)).toBe(
      true,
    );
  });
  it("credits only seed receipts with proven positive winning field pixels", () => {
    const gl = new FakeWebGL2RenderingContext();
    const map = { triggerRepaint: vi.fn() };
    const a = { sourceId: "a", name: "A", attributionText: "original notice" };
    const layer = new TransitFieldLayer({
      id: "field",
      seeds: [
        { lng: 0, lat: 0, arrivalSeconds: 0, contributors: [a] },
        { lng: 1, lat: 1, arrivalSeconds: 30, contributors: [{ sourceId: "b", name: "B" }] },
      ],
      thresholdsMinutes: [15],
    });
    layer.onAdd(map as never, gl as never);
    layer.prerender(gl as never, PROJECTION);
    layer.render(gl as never);
    expect(layer.renderedContributors()).toEqual([]);
    expect(gl.queries).toHaveLength(2);
    a.attributionText = "changed metadata";
    const [first, second] = gl.queries;
    if (!first || !second) throw new Error("Missing per-seed GPU query");
    first.available = true;
    first.result = true;
    second.available = true;
    second.result = false;
    layer.render(gl as never);
    expect(layer.renderedContributors()).toEqual([{ ...a, attributionText: "original notice" }]);
    layer.setData([], [], []);
    expect(layer.renderedContributors()).toEqual([]);
    layer.onRemove(map as never, gl as never);
    expect(layer.renderedContributors()).toEqual([]);
  });
  it("does not credit transparent/empty field query results", () => {
    const gl = new FakeWebGL2RenderingContext();
    const map = { triggerRepaint: vi.fn() };
    const layer = new TransitFieldLayer({
      id: "field",
      seeds: [{ lng: 0, lat: 0, arrivalSeconds: 0, contributors: [{ sourceId: "a", name: "A" }] }],
      thresholdsMinutes: [15],
    });
    layer.onAdd(map as never, gl as never);
    layer.prerender(gl as never, PROJECTION);
    layer.render(gl as never);
    gl.queries.forEach((query) => {
      query.available = true;
      query.result = false;
    });
    layer.render(gl as never);
    expect(layer.renderedContributors()).toEqual([]);
  });
  it("reuploads retained field instances when the engine re-adds the same layer after a style reset", () => {
    const gl = new FakeWebGL2RenderingContext();
    const map = { triggerRepaint: vi.fn() };
    const layer = new TransitFieldLayer({
      id: "field",
      seeds: [{ lng: 0, lat: 0, arrivalSeconds: 0 }],
      thresholdsMinutes: [15],
    });
    const args = PROJECTION;
    layer.onAdd(map as never, gl as never);
    layer.prerender(gl as never, args);
    layer.onRemove(map as never, gl as never);
    layer.onAdd(map as never, gl as never);
    const before = gl.bufferDataCalls;
    layer.prerender(gl as never, args);
    expect(gl.bufferDataCalls).toBe(before + 1);
  });
  it.each(["matrix", "viewport", "target"])(
    "rejects delayed old-paint positive tickets after the rendered %s changes",
    (change) => {
      const gl = new FakeWebGL2RenderingContext();
      const layer = new TransitFieldLayer({
        id: "field",
        seeds: [
          { lng: 0, lat: 0, arrivalSeconds: 0, contributors: [{ sourceId: "a", name: "A" }] },
        ],
        thresholdsMinutes: [15],
      });
      layer.onAdd({ triggerRepaint() {} } as never, gl as never);
      const matrix = new Float32Array(16);
      layer.prerender(gl as never, projected(matrix));
      layer.render(gl as never);
      const old = gl.queries[0];
      if (!old) throw new Error("Missing GPU query");
      if (change === "matrix") matrix[12] = 100;
      if (change === "viewport") gl.drawingBufferWidth = 640;
      if (change === "target") gl.bindFramebuffer(gl.FRAMEBUFFER, { target: "replacement" });
      layer.prerender(gl as never, projected(matrix));
      layer.render(gl as never);
      old.available = true;
      old.result = true;
      layer.render(gl as never);
      expect(layer.renderedContributors()).toEqual([]);
    },
  );
  it("retains the actual old texture receipt when newer props arrive between prerender and render", () => {
    const gl = new FakeWebGL2RenderingContext();
    const layer = new TransitFieldLayer({
      id: "field",
      seeds: [
        {
          lng: 0,
          lat: 0,
          arrivalSeconds: 0,
          contributors: [{ sourceId: "a", name: "A", attributionText: "old notice" }],
        },
      ],
      thresholdsMinutes: [15],
    });
    layer.onAdd({ triggerRepaint() {} } as never, gl as never);
    const args = PROJECTION;
    layer.prerender(gl as never, args);
    layer.render(gl as never);
    const old = gl.queries[0];
    if (!old) throw new Error("Missing GPU query");
    layer.setData(
      [{ lng: 0, lat: 0, arrivalSeconds: 0, contributors: [{ sourceId: "b", name: "B" }] }],
      [30],
    );
    old.available = true;
    old.result = true;
    layer.render(gl as never);
    expect(layer.renderedContributors()).toEqual([
      { sourceId: "a", name: "A", attributionText: "old notice" },
    ]);
    layer.prerender(gl as never, args);
    layer.render(gl as never);
    expect(layer.renderedContributors()).toEqual([]);
  });
  it("clears already-proven credit immediately after changed-view paint and bounds new query batches", () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const gl = new FakeWebGL2RenderingContext();
    const layer = new TransitFieldLayer({
      id: "field",
      seeds: [{ lng: 0, lat: 0, arrivalSeconds: 0, contributors: [{ sourceId: "a", name: "A" }] }],
      thresholdsMinutes: [15],
    });
    layer.onAdd({ triggerRepaint() {} } as never, gl as never);
    const matrix = new Float32Array(16);
    layer.prerender(gl as never, projected(matrix));
    layer.render(gl as never);
    const old = gl.queries[0];
    if (!old) throw new Error("Missing GPU query");
    old.available = true;
    old.result = true;
    layer.render(gl as never);
    expect(layer.renderedContributors()).toHaveLength(1);
    for (let i = 1; i <= 20; i++) {
      now = i * 10;
      matrix[12] = i;
      layer.prerender(gl as never, projected(matrix));
      layer.render(gl as never);
      expect(layer.renderedContributors()).toEqual([]);
    }
    expect(gl.queries).toHaveLength(1);
    now = 250;
    layer.prerender(gl as never, projected(matrix));
    layer.render(gl as never);
    expect(gl.queries).toHaveLength(2);
  });
});
