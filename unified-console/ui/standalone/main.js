import '../app/javascript/entrypoints/dashboard.js';

// dashboard.js mounts the app on window.onload. Module scripts normally run
// before load, but keep a fallback for slow HMR reloads.
if (document.readyState === 'complete') {
  window.onload?.();
}
