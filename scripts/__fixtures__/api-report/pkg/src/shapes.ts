interface Leaf {
  readonly value: string;
}
interface Hidden {
  leaf: Leaf;
}
export interface Callable {
  (value: Hidden): Leaf;
  new (value: Hidden): Leaf;
  readonly [key: string]: unknown;
  readonly id: string;
  readonly list: string[] | null;
}
export type Generic<T extends string = "x"> = { value: T; hidden: Hidden };
export abstract class Base extends Error {
  readonly own = 1;
  protected abstract run(): void;
  protected constructor() {
    super();
  }
}
export class Child extends Base {
  protected run() {}
}
export const enum Color {
  Red = 1,
}
export type { Child as TypeOnlyChild };
