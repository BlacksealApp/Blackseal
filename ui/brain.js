function projectPanel() {
  sheet(
    "Projects & connections",
    "folders",
    '<p>Organization uses the shared Brain. Choosing a project changes the shared working folder. Assign an individual project folder when needed. Running agents keep their current folders.</p><button class="outline full" data-act="organization">Organization workspace</button><button class="primary full" id="openDir">Change shared project focus</button><div class="section"><h3>Recent projects</h3></div>' +
      state.projects
        .map(
          (d, i) =>
            '<button class="command file" data-project="' +
            i +
            '">' +
            icon("folder") +
            esc(d) +
            "</button>",
        )
        .join("") +
      '<div class="section"><h3>Connected folders</h3></div>' +
      state.locations
        .map(
          ([name], i) =>
            '<button class="command" data-location="' +
            i +
            '">' +
            icon("cloud") +
            esc(name) +
            "</button>",
        )
        .join("") +
      '<p>Choose a local or synced directory. Mounted Google Drive folders appear here automatically. Files in cloud folders follow that service’s sharing and sync settings.</p><div class="section"><h3>GitHub</h3></div><button id="repos" class="outline full">Browse repositories with gh</button><div id="repoList"></div><p>Uses this Mac’s GitHub CLI login. Listing and cloning contact GitHub.</p>',
  );
  $("#openDir").onclick = () => dispatch("folder");
  drawer.querySelectorAll("[data-project]").forEach(
    (b) =>
      (b.onclick = async () => {
        await act("project", { path: state.projects[b.dataset.project] });
        close();
      }),
  );
  drawer.querySelectorAll("[data-location]").forEach(
    (b) =>
      (b.onclick = async () => {
        await act("folder", { location: b.dataset.location });
        close();
      }),
  );
  $("#repos").onclick = async () => {
    const list = $("#repoList");
    list.textContent = "Loading…";
    try {
      const repos = await act("repos");
      list.innerHTML =
        repos
          .map(
            (r, i) =>
              '<button class="command" data-repo="' +
              i +
              '">' +
              icon("git-branch") +
              esc(r) +
              "</button>",
          )
          .join("") || "No visible repositories.";
      paint();
      list.querySelectorAll("button").forEach(
        (b) =>
          (b.onclick = async () => {
            b.disabled = true;
            try {
              await act("clone", { repo: repos[b.dataset.repo] });
              close();
            } finally {
              b.disabled = false;
            }
          }),
      );
    } catch {
      list.textContent = "Unable to load repositories.";
    }
  };
}
function drawBrain(notes, selected, onSelect) {
  const canvas = $("#network"),
    ctx = canvas.getContext("2d");
  const items = [...notes]
    .sort((a, b) => Number(b.name === selected) - Number(a.name === selected))
    .slice(0, 120);
  const links = [];
  for (const [i, n] of items.entries())
    for (const m of n.text.matchAll(/\[\[([^\]|#]+)[^\]]*\]\]/g)) {
      const j = items.findIndex(
        (d) => d.name === m[1] || d.name.split("/").pop() === m[1],
      );
      if (j >= 0 && i !== j) links.push([i, j]);
    }
  const colors = ["#ffce88", "#b09aff", "#76d6d6", "#ed9d92"];
  const points = items.map((n, i) => {
    const t = i * 2.39996,
      r = i ? 0.36 + 0.49 * Math.sqrt(i / items.length) : 0;
    return {
      n,
      x: 0.5 + 0.47 * r * Math.cos(t),
      y: 0.5 + 0.465 * r * Math.sin(t),
      c: colors[i % 4],
    };
  });
  let w,
    h,
    hover = -1;
  function hit(e) {
    return points.findIndex(
      (p) => Math.hypot(e.offsetX - p.x * w, e.offsetY - p.y * h) < 19,
    );
  }
  canvas.onmousemove = (e) => {
    hover = hit(e);
    canvas.style.cursor = hover < 0 ? "default" : "pointer";
    canvas.title = points[hover]?.n.name || "";
  };
  canvas.onclick = (e) => {
    const p = points[hit(e)];
    if (p) onSelect(p.n);
  };
  function frame(time) {
    if (!canvas.isConnected || drawer.hidden) return;
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    if (canvas.width !== w * 2 || canvas.height !== h * 2) {
      canvas.width = w * 2;
      canvas.height = h * 2;
      ctx.scale(2, 2);
    }
    ctx.clearRect(0, 0, w, h);
    const t = matchMedia("(prefers-reduced-motion: reduce)").matches
      ? 0
      : time * 0.00065;
    ctx.globalCompositeOperation = "lighter";
    for (let j = 0; j < 42; j++) {
      ctx.beginPath();
      for (let k = 0; k <= 160; k++) {
        const u = k / 160,
          v = (j - 21) / 21,
          a = Math.sin(u * Math.PI);
        const y =
          h *
          (0.5 +
            a *
              (0.25 * Math.sin(10 * u + v * 2 + t) * Math.cos(v * 2 + t * 0.3) +
                v * 0.18 +
                0.04 * Math.sin(27 * u + t + v * 5)));
        ctx.lineTo(w * u, y);
      }
      ctx.strokeStyle = j < 21 ? "#a576ff22" : "#58b8c922";
      ctx.lineWidth = 0.65;
      ctx.stroke();
    }
    for (let n = 0; n < 145; n++) {
      ctx.fillStyle = "#dcc4ff55";
      ctx.fillRect((n * 97.31) % w, (n * n * 37.23) % h, 1.2, 1.2);
    }
    for (const [i, j] of links.slice(0, 350)) {
      const a = points[i],
        b = points[j],
        x = a.x * w,
        y = a.y * h,
        u = b.x * w,
        v = b.y * h;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.bezierCurveTo((x + u) / 2, y, (x + u) / 2, v, u, v);
      ctx.strokeStyle = i === 0 || j === 0 ? "#e6c3ffbb" : "#aae1ff55";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.setLineDash([3, 64]);
      ctx.lineDashOffset = -t * 50;
      ctx.strokeStyle = "#ffd493";
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.setLineDash([]);
    }
    points.forEach(({ n, x, y, c }, i) => {
      x *= w;
      y *= h;
      const r = i === hover || !i ? 8 : 4;
      const g = ctx.createRadialGradient(x, y, 0, x, y, r * 5);
      g.addColorStop(0, c + "99");
      g.addColorStop(1, c + "00");
      ctx.fillStyle = g;
      ctx.fillRect(x - r * 5, y - r * 5, r * 10, r * 10);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, 7);
      ctx.fillStyle = c;
      ctx.fill();
      if (!i || i === hover || items.length < 15) {
        ctx.textAlign = "center";
        ctx.font = "12px Manrope";
        ctx.fillStyle = "#eadfce";
        ctx.fillText(
          n.name.split("/").pop().slice(0, 26),
          Math.min(w - 68, Math.max(68, x)),
          y + 23,
        );
      }
    });
    if (!points.length) {
      ctx.fillStyle = "#fff1dd";
      ctx.font = "26px Fraunces";
      ctx.textAlign = "center";
      ctx.fillText("Project memory", w / 2, h / 2);
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
let dirtyNote = false;
async function brainPanel() {
  sheet("Brain", "brain-circuit", "<p>Loading local notes…</p>");
  let notes = await act("notes");
  if (page !== "brain") return;
  let active = notes[0];
  function show(note) {
    if (dirtyNote && !confirm("Discard unsaved changes?")) return;
    dirtyNote = false;
    active = note;
    sheet(
      "Brain",
      "brain-circuit",
      '<div class="brainGrid"><div><canvas id="network"></canvas><div class="row"><button id="pickVault" class="outline">' +
        (state.vault ? "Change shared folder" : "Choose Markdown folder") +
        "</button>" +
        (state.vault
          ? '<button id="vaultShow">Finder</button><button id="reloadBrain">Refresh</button>'
          : "") +
        "</div><p>" +
        esc(state.vault || "The shared Brain is ready for all agents.") +
        '</p><p>Waves are decorative. Lines follow [[note links]]. Select a node to read it. Notes/ contains reusable notes. Briefs/ contains labeled fresh-chat briefs for individual agents. AGENTS.md explains the convention.</p></div><div id="editor"></div></div>',
    );
    $("#pickVault").onclick = async () => {
      if (dirtyNote && !confirm("Discard unsaved edits?")) return;
      dirtyNote = false;
      await act("vault");
      brainPanel();
    };
    drawBrain(notes, note?.name, show);
    if (!state.vault) {
      $("#editor").innerHTML =
        "<h2>One shared Brain for all models</h2><p>Keep decisions, open questions and handoffs in ordinary Markdown files. Add [[links]] to connect ideas. Agents can find and read relevant notes on demand through the Brain tool.</p>";
      return;
    }
    $("#vaultShow").onclick = () => act("vaultShow");
    $("#reloadBrain").onclick = () => {
      if (!dirtyNote || confirm("Discard edits and refresh from disk?")) {
        dirtyNote = false;
        brainPanel();
      }
    };
    $("#editor").innerHTML =
      '<div class="row"><input id="findNote" placeholder="Find a note"><button id="newNote" class="outline">+ New</button></div><div id="noteList"></div><input id="noteName" placeholder="Note title" ' +
      (note ? "readonly" : "") +
      '><textarea id="noteText" placeholder="Write Markdown. Connect a note with [[Title]]."></textarea><div class="row"><button class="primary" id="saveNote">Save note</button><button class="outline" id="brief">Copy brief</button></div><p id="sizeHint"></p>';
    const list = () => {
      $("#noteList").innerHTML = notes
        .map((n, i) =>
          n.name.toLowerCase().includes($("#findNote").value.toLowerCase())
            ? '<button data-note="' +
              i +
              '" class="' +
              (n === active ? "on" : "") +
              '">' +
              esc(n.name) +
              "</button>"
            : "",
        )
        .join("");
      drawer
        .querySelectorAll("[data-note]")
        .forEach((b) => (b.onclick = () => show(notes[b.dataset.note])));
    };
    $("#findNote").oninput = list;
    list();
    $("#noteName").value = note?.name || "";
    $("#noteText").value = note?.text || "";
    $("#noteText").oninput = $("#noteName").oninput = () => (dirtyNote = true);
    $("#newNote").onclick = () => show(undefined);
    $("#saveNote").onclick = async () => {
      const name = $("#noteName").value.trim();
      notes = await act("note", {
        name,
        text: $("#noteText").value,
        rev: active?.rev,
      });
      dirtyNote = false;
      show(notes.find((n) => n.name === name));
      toast("Saved Markdown");
    };
    $("#brief").onclick = async () => {
      const text = $("#noteText").value;
      const linked = notes
        .filter((n) => text.includes("[[" + n.name + "]]") && n !== active)
        .slice(0, 4);
      const brief = [
        "# " + $("#noteName").value,
        text.slice(0, 1800),
        ...linked.map((n) => "## " + n.name + "\n" + n.text.slice(0, 360)),
      ]
        .join("\n")
        .slice(0, 3400);
      await navigator.clipboard.writeText(brief);
      toast(
        "Copied " + brief.length + " characters. Paste into a fresh session.",
      );
    };
    $("#sizeHint").textContent =
      "Copy brief takes an excerpt of this note and up to four linked notes, capped at 3,400 characters. No model call.";
  }
  show(active);
}
