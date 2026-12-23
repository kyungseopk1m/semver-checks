export interface Virtual {
  rects?(): Array<{ width: number }> | DOMRectList;
  changed?(): number;
  accepts?(id: string): void;
  required?(): number;
  frozen?(): number;
}
export type Actions = { run?: ((id: string) => boolean) | undefined };
