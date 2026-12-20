export interface ScaleSliderOptions {
  className?: string;
  min: number;
  soft: number;
  max: number;
  step?: number;
  label: string;
  format?: (value: number) => string;
  room: () => number;
  onInput?: (value: number) => void;
  onChange?: (value: number) => void;
}

export interface ScaleSliderHandle {
  el: HTMLElement;
  readonly value: number;
  readonly active: boolean;
  set(value: number): void;
  nudge(dir: number): void;
  relayout(): void;
}

export function scaleSlider(doc: Document, opts: ScaleSliderOptions): ScaleSliderHandle;
