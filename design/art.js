// Four original geometric engravings. Pure SVG, no session or filesystem access.
window.engraving = function (index) {
  const rays = Array.from(
    { length: 72 },
    (_, i) =>
      '<path transform="rotate(' +
      i * 5 +
      ')" d="M0 -58 V-' +
      (i % 6 === 0 ? 70 : i % 3 === 0 ? 65 : 61) +
      '"/>',
  ).join("");
  const paths = [
    '<ellipse rx="56" ry="20" transform="rotate(-32)"/><ellipse rx="56" ry="20" transform="rotate(32)"/><ellipse rx="20" ry="56"/><circle r="34"/><path d="M-65 0H65M0-65V65"/>',
    '<path d="M-9-48A49 49 0 1 0 42 25 A44 44 0 0 1 -9-48Z"/><path d="m18-37 5 17 16 5-16 5-5 17-5-17-16-5 16-5Z"/><circle cx="-32" cy="12" r="7"/><path d="M-50 32H50M-32-44V46"/>',
    '<path d="M0-54 49 26H-49ZM0 54 49-26H-49Z"/><circle r="28"/><circle r="20"/><path d="M-70 0H70M0-70V70M-35-35 35 35M-35 35 35-35"/>',
    Array.from(
      { length: 8 },
      (_, i) =>
        '<ellipse rx="16" ry="40" cy="-14" transform="rotate(' +
        i * 45 +
        ')"/>',
    ).join("") + '<circle r="39"/><circle r="15"/>',
  ];
  return (
    '<svg class="etch" viewBox="-96 -76 192 152" fill="none" stroke="currentColor" stroke-width=".85"><g opacity=".55">' +
    rays +
    '<circle r="56"/><circle r="52"/><path d="M-92 0H92M0-76V76"/></g>' +
    paths[index] +
    '<g fill="currentColor"><circle r="3"/><circle cx="-74" r="2"/><circle cx="74" r="2"/><path d="M0-13 2-2 11 0 2 2 0 13-2 2-11 0-2-2Z"/></g></svg>'
  );
};
