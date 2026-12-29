// Loaded before the styles, so a light-theme user never sees a dark first frame.
// The stored preference in SQLite is the source of truth; App.tsx keeps this copy in step.
try {
  if (localStorage.getItem("elodev.theme") === "light") document.documentElement.dataset.theme = "light";
} catch {
  // Storage unavailable: start dark.
}
