// Design tokens — "Dell 1996" interpretation (see DESIGN.md): a literal black
// page frame, flat white surfaces, 1px black hairlines, NO soft shadows, sharp
// 0-radius corners, chunky Arial Black display + Helvetica caps UI + Times body,
// and a single reserved Dell-red accent. We adopt dell-1996's FORM but skip its
// eight catalog tints: the chrome stays black/white so it never biases how the
// designer judges THREAD colours on the canvas (the tool's §7.5 rule). Red is
// reserved — one primary action + the active indicator — never a large field.
export const T = {
  bg: '#ffffff', // page surface (inside the black frame)
  panel: '#ffffff', // side panels
  panelSolid: '#ffffff', // cards (separated by hairline borders, not fill)
  ink: '#000000', // pure black text — no warm-near-black softening, per dell
  inkSoft: '#5a5a5a', // secondary copy / captions
  line: '#000000', // every hairline + card/panel border is 1px black
  active: '#000000', // active = black fill, white text (dell button-primary)
  activeInk: '#ffffff',
  accent: '#e91d2a', // Dell red — RESERVED (primary action + active indicator only)
  pill: '#f1f1f1', // input / control fill (faint grey on white)
  hover: '#ececec', // pointer hover fill
  artboard: '#ffffff', // the canvas (white fabric default)
  radius: 0, // sharp — dell-1996 has no rounded corners (only round seals)
  // type: sans for UI, serif for body — the inverse of the modern convention
  // and the dead giveaway of mid-90s typography.
  display: "'Arial Black', 'Arial Bold', Arial, sans-serif", // chunky 900 titles
  ui: "Helvetica, 'Helvetica Neue', Arial, sans-serif", // bold caps UI labels
  body: "'Times New Roman', Times, serif", // prose / hints
  mono: "'SFMono-Regular', ui-monospace, monospace", // kept for raw numeric readouts
}
