/** The trial's own part of the device window: closing it for good. */
document.getElementById("trial-quit").addEventListener("click", () => {
  void window.__TAURI__.core.invoke("quit_trial");
});
