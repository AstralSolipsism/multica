import type { InspirationCard } from "@multica/core/api";

export type InspirationView = "gallery" | "wiki" | "review" | "submissions";

export interface InspirationFocus {
  view: "gallery" | "wiki" | "review";
  category?: string;
  concept?: string;
  item?: string;
}

export interface InspirationPlayerContextValue {
  activeItem: InspirationCard | null;
  drawerItem: InspirationCard | null;
  isPlaying: boolean;
  play: (item: InspirationCard) => void;
  openItem: (item: InspirationCard, options?: { autoplay?: boolean }) => void;
  closeItem: () => void;
  stop: () => void;
  togglePlayback: () => void;
}

export interface InspirationViewFocusProps {
  onFocusChange: (focus: Partial<InspirationFocus>) => void;
}
