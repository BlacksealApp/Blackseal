(saved) => {
  if (window.top !== window || localStorage.getItem("carried")) return;
  for (const [name, value] of Object.entries(saved)) if (localStorage.getItem(name) === null) localStorage.setItem(name, value);
  localStorage.setItem("carried", "1");
}
