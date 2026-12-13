// Four cut-paper marks. Each facet is drawn on the same 24-unit grid.
window.sigil = (index) => {
  const shapes = [
    // Sun
    [8, "M12 0 14 6 12 10 10 6Z"],
    // Eclipse
    [
      1,
      "M13 1a11 11 0 1 0 10 14A10 10 0 0 1 13 1ZM18 2l1.6 4.4L24 8l-4.4 1.6L18 14l-1.6-4.4L12 8l4.4-1.6Z",
    ],
    // Compass
    [4, "M12 0 15 8 12 11 9 8Z M17 7 21 3 19 9 15 10Z"],
    // Knot
    [4, "M12 6 17 1 23 7 18 12 15 9 17 7 17 6 16 6 14 8Z M12 9 15 12 12 12Z"],
  ];
  const [count, path] = shapes[index];
  const facets = Array.from(
    { length: count },
    (_, n) =>
      '<path transform="rotate(' +
      (n * 360) / count +
      ' 12 12)" d="' +
      path +
      '"/>',
  ).join("");
  return (
    '<svg class="sigil s' +
    index +
    '" aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">' +
    facets +
    "</svg>"
  );
};

// The four-pointed star from the Eclipse mark, alone, for decorative accents.
window.star = () =>
  '<svg class="sigil star" aria-hidden="true" viewBox="0 0 24 24" fill="currentColor"><path d="M12 0l3.2 8.8L24 12l-8.8 3.2L12 24l-3.2-8.8L0 12l8.8-3.2Z"/></svg>';
