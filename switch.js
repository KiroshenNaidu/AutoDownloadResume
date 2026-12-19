/* Draws every <input type="checkbox" class="switch"> as the pixel-coin switch
   from switch.css. It adds the drawing (track, tick/cross marks, coin with a
   sad and a happy face) right after each checkbox. The checkbox itself stays
   and does all the real work; the drawing is hidden from screen readers.

   Loaded by popup.html and options.html. The checkboxes must sit inside a
   <label>, so clicking the drawing ticks the checkbox. */

(function drawSwitches() {
  const SVG_NS = "http://www.w3.org/2000/svg";

  // Pixel-art shapes, each drawn on a small grid (viewBox).
  const SHAPES = {
    tick: ["0 0 8 8", ["M1,4h2v2H1zm1,1h2v2H2zm1,1h2v2H3zm1,-2h2v3H4zm1,-2h2v3H5zm1,-2h2v3H6z"]],
    cross: ["0 0 8 8", ["M3,3h2v2H3zM2,2h2v2H2zM1,1h2v2H1zM4,2h2v2H4zM5,1h2v2H5zM2,4h2v2H2zM1,5h2v2H1zM4,4h2v2H4zM5,5h2v2H5z"]],
    sad: ["0 0 16 16", ["M3,2h3v1H3zm7,1h3v-1h-3z", "M4,4h2v3H4zm6,0h2v3h-2z", "M3,11h2v2H3zm8,0h2v2h-2zm-6,-2h6v2H5z"]],
    happy: ["0 0 16 16", ["M3,2h3v1H3zm7,0h3v1h-3z", "M4,4h2v3H4zm6,0h2v3h-2z", "M3,9h2v2H3zm8,0h2v2h-2zm-6,2h6v2H5z"]]
  };

  function span(className, ...children) {
    const el = document.createElement("span");
    el.className = className;
    el.append(...children);
    return el;
  }

  function pixelArt(name) {
    const [viewBox, paths] = SHAPES[name];
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", viewBox);
    svg.setAttribute("fill", "currentColor");
    for (const d of paths) {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", d);
      svg.append(path);
    }
    return svg;
  }

  for (const input of document.querySelectorAll("input.switch")) {
    const track = span("switch-track",
      span("switch-mark switch-mark-on", pixelArt("tick")),
      span("switch-mark switch-mark-off", pixelArt("cross")),
      span("switch-coin",
        span("switch-face switch-face-sad", pixelArt("sad")),
        span("switch-face switch-face-happy", pixelArt("happy"))));
    track.setAttribute("aria-hidden", "true");
    input.after(track);
  }
})();
