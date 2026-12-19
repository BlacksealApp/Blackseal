module.exports = function glass(file, load = require) {
  let native;
  try {
    native = load(file);
  } catch {}
  return (win, on, solid) => {
    if (!native) {
      win.setBackgroundColor(solid);
      return false;
    }
    if (on) win.setBackgroundColor("#00000000");
    const shown = native.set(win.getNativeWindowHandle(), on);
    if (!shown) win.setBackgroundColor(solid);
    return shown;
  };
};
