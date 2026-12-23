export interface Virtual {
  rects?: (() => { width: number }[] | DOMRectList) | undefined;
  changed?: (() => number | undefined) | undefined;
  accepts?: (id: number) => void;
  required: () => number;
  readonly frozen?: () => number;
}
export type Actions = { run?(id: string): boolean };
