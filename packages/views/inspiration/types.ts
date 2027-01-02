import type { InspirationCard } from "@multica/core/api";

export type InspirationView = "gallery" | "wiki" | "review" | "submissions";

export interface InspirationFocus {
  view: "gallery" | "wiki" | "review";
  category?: string;
  concept?: string;
  item?: string;
}

export interface OpenItemOptions {
  autoplay?: boolean;
  list?: InspirationCard[];
  wiki?: boolean;
}

export interface InspirationPlayerContextValue {
  activeItem: InspirationCard | null;
  detailItem: InspirationCard | null;
  isPlaying: boolean;
  play: (item: InspirationCard, options?: { preview?: boolean }) => void;
  openItem: (item: InspirationCard, options?: OpenItemOptions) => void;
  stop: () => void;
  togglePlayback: () => void;
}
