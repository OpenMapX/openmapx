import type { CustomLayerInterface, Map as MapLibreMap } from "maplibre-gl";
import { clientLog } from "@/lib/clientLog";
import { createProgram } from "./skyProgram";

// At the normal 60° pitch limit the sky lies outside the viewport. MapLibre
// only fogs displaced terrain, and only above 60°. Draw just the far third
// beneath the route and symbols. The centre and foreground get no fragments.
const VERTEX = `#version 300 es
out float v_distance;
void main() {
  v_distance = float(gl_VertexID >> 1);
  gl_Position = vec4(float(gl_VertexID & 1) * 2.0 - 1.0,
                     mix(0.34, 1.0, v_distance), 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
in float v_distance;
uniform vec3 u_horizon;
uniform float u_opacity;
out vec4 color;
void main() {
  float alpha = u_opacity * v_distance * v_distance;
  color = vec4(u_horizon * alpha, alpha);
}`;

export class MercatorHorizon implements CustomLayerInterface {
  readonly id = "openmapx-mercator-horizon";
  readonly type = "custom";
  readonly renderingMode = "2d";

  private color: [number, number, number] = [0, 0, 0];
  private resources?: {
    map: MapLibreMap;
    gl: WebGL2RenderingContext;
    program: WebGLProgram;
    horizon: WebGLUniformLocation | null;
    opacity: WebGLUniformLocation | null;
  };

  setColor(color: [number, number, number]): void {
    this.color = color;
  }

  onAdd(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    // Style/context replacement can skip onRemove.
    this.onRemove();
    try {
      const program = createProgram(gl, VERTEX, FRAGMENT);
      this.resources = {
        map,
        gl,
        program,
        horizon: gl.getUniformLocation(program, "u_horizon"),
        opacity: gl.getUniformLocation(program, "u_opacity"),
      };
    } catch (error) {
      clientLog.warn("Unable to render the Mercator horizon", error);
    }
  }

  render(gl: WebGL2RenderingContext): void {
    if (!this.resources) return;
    const { map, program, horizon, opacity } = this.resources;
    const strength = Math.min(1, (map.getPitch() - 40) / 20);
    if (strength <= 0) return;
    // MapLibre sets premultiplied blending and read-only depth for 2D
    // custom layers, unbinds its VAO and invalidates the program afterward.
    // biome-ignore lint/correctness/useHookAtTopLevel: WebGL API
    gl.useProgram(program);
    gl.uniform3f(horizon, ...this.color);
    gl.uniform1f(opacity, 0.38 * strength);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  onRemove(): void {
    if (!this.resources) return;
    this.resources.gl.deleteProgram(this.resources.program);
    this.resources = undefined;
  }
}
