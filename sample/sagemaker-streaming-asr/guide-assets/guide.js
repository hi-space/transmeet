(() => {
  "use strict";
  const data = JSON.parse(document.getElementById("guide-data").textContent);
  const pageNodes = [...document.querySelectorAll("[data-page]")];
  const pageLinks = [...document.querySelectorAll("[data-page-link]")];
  const layout = document.getElementById("page-layout");
  const main = document.getElementById("main");
  const dialog = document.getElementById("search-dialog");
  const input = document.getElementById("search-input");
  const results = document.getElementById("search-results");
  const searchCount = document.getElementById("search-count");
  const menuButton = document.getElementById("menu-toggle");
  const toast = document.getElementById("toast");
  let currentPage = "home";
  let headings = [];
  let toastTimer;
  let selectedSearch = -1;
  let scrollPending = false;
  let printDetails = [];

  function closeNav() {
    document.body.classList.remove("nav-open");
    menuButton.setAttribute("aria-expanded", "false");
    menuButton.setAttribute("aria-label", "메뉴 열기");
    document.getElementById("sidebar").inert = innerWidth <= 760;
    document.querySelector(".workspace").inert = false;
  }

  function notify(message) {
    clearTimeout(toastTimer);
    toast.textContent = message;
    toast.classList.add("visible");
    toastTimer = setTimeout(() => toast.classList.remove("visible"), 2600);
  }

  function updateScroll() {
    scrollPending = false;
    const max = document.documentElement.scrollHeight - innerHeight;
    document.getElementById("reading-progress").style.transform = `scaleX(${max > 0 ? Math.min(1, scrollY / max) : 0})`;
    let active = headings[0]?.id;
    for (const heading of headings) {
      if (heading.offsetParent && heading.getBoundingClientRect().top <= 150) active = heading.id;
    }
    document.querySelectorAll("#page-toc a").forEach(link => {
      if (link.dataset.heading === active) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    });
  }

  function route() {
    const [requested, section] = location.hash.slice(1).split("/");
    const page = data.pages[requested] ? requested : "home";
    const metadata = data.pages[page];
    const pageChanged = currentPage !== page;
    currentPage = page;
    pageNodes.forEach(node => { node.hidden = node.dataset.page !== page; });
    pageLinks.forEach(link => {
      if (link.dataset.pageLink === page) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    });
    layout.classList.toggle("has-outline", page !== "home");
    document.documentElement.dataset.currentPage = page;
    document.getElementById("current-label").textContent = metadata.label;
    document.getElementById("source-link").href = metadata.source;
    document.title = `${metadata.label} · Streaming ASR 가이드`;
    const toc = document.getElementById("page-toc");
    toc.replaceChildren();
    metadata.headings.forEach(heading => {
      const link = document.createElement("a");
      link.href = `#${page}/${heading.key}`;
      link.textContent = heading.title;
      link.dataset.heading = heading.id;
      if (heading.level >= 4) link.className = "subsection";
      toc.append(link);
    });
    headings = metadata.headings.map(item => document.getElementById(item.id)).filter(Boolean);
    closeNav();
    requestAnimationFrame(() => {
      const target = section && document.getElementById(`${page}-${section}`);
      if (target) {
        let parent = target.parentElement;
        while (parent) {
          if (parent.tagName === "DETAILS") parent.open = true;
          parent = parent.parentElement;
        }
        target.scrollIntoView({ behavior: "instant", block: "start" });
        target.tabIndex = -1;
        target.focus({ preventScroll: true });
      } else {
        scrollTo({ top: 0, behavior: "instant" });
        if (pageChanged) {
          const title = document.querySelector(`#page-${page} h1`);
          title.tabIndex = -1;
          title.focus({ preventScroll: true });
        }
      }
      updateScroll();
    });
  }

  function snippet(text, query) {
    const at = query ? text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase()) : 0;
    const start = Math.max(0, at - 35);
    return `${start ? "…" : ""}${text.slice(start, start + 130)}${text.length > start + 130 ? "…" : ""}`;
  }

  function renderSearch() {
    const query = input.value.trim().toLocaleLowerCase();
    const terms = query.split(/\s+/).filter(Boolean);
    let matches;
    if (!terms.length) {
      matches = Object.entries(data.pages).filter(([id]) => id !== "home").map(([id, page]) => ({
        page: id, pageLabel: page.label, title: page.title, text: page.description, route: `#${id}`,
      }));
      searchCount.textContent = "예: on-demand, IAM, 오디오, --apply";
    } else {
      matches = data.search.map(entry => {
        const text = `${entry.pageLabel} ${entry.title} ${entry.text}`.toLocaleLowerCase();
        if (!terms.every(term => text.includes(term))) return null;
        const title = entry.title.toLocaleLowerCase();
        return { ...entry, score: terms.reduce((score, term) => score + (title.includes(term) ? 8 : 1), 0) };
      }).filter(Boolean).sort((a, b) => b.score - a.score).slice(0, 16);
      searchCount.textContent = `${matches.length}개의 관련 항목`;
    }
    selectedSearch = -1;
    results.replaceChildren();
    if (!matches.length) {
      const empty = document.createElement("p");
      empty.className = "search-empty";
      empty.textContent = "일치하는 항목이 없습니다. 다른 키워드로 검색해 보세요.";
      results.append(empty);
      return;
    }
    matches.forEach(entry => {
      const link = document.createElement("a");
      link.className = "search-result";
      link.href = entry.route;
      const label = document.createElement("small");
      label.textContent = entry.pageLabel.toUpperCase();
      const title = document.createElement("strong");
      title.textContent = entry.title;
      const description = document.createElement("p");
      description.textContent = snippet(entry.text, terms[0]);
      link.append(label, title, description);
      results.append(link);
    });
  }

  function openSearch() {
    closeNav();
    if (!dialog.open) dialog.showModal();
    input.value = "";
    renderSearch();
    input.focus();
  }

  async function copyCode(button) {
    const code = document.getElementById(button.dataset.copy);
    if (!code) return;
    const text = code.textContent;
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch (_) { /* File URLs may deny the asynchronous Clipboard API. */ }
    if (!copied) {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("aria-label", "복사할 코드");
      area.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
      document.body.append(area);
      area.select();
      try { copied = document.execCommand("copy"); } catch (_) { copied = false; }
      area.remove();
      button.focus({ preventScroll: true });
    }
    if (copied) {
      const label = button.querySelector("span");
      label.textContent = "복사됨";
      notify("코드를 복사했습니다.");
      setTimeout(() => { label.textContent = "복사"; }, 1800);
    } else {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      notify("코드를 선택했습니다. Ctrl+C 또는 ⌘C로 복사하세요.");
    }
  }

  const modes = {
    warm: {
      state: "READY WHEN YOU ARE", summary: "GPU 1대를 준비 상태로 유지합니다.",
      steps: ["미리 배포", "오디오 전송", "준비 상태 유지"],
      note: "반복해서 호출할 때 적합합니다. 요청이 없어도 엔드포인트를 유지하므로 실습 후 직접 정리해야 합니다.",
      command: "python deploy.py … --apply --wait",
    },
    "on-demand": {
      state: "PROVISION WHEN NEEDED", summary: "호출할 때 만들고, 사용 후 삭제합니다.",
      steps: ["생성·준비 대기", "오디오 전송", "엔드포인트 삭제"],
      note: "대기 중에는 GPU 엔드포인트가 없습니다. 처음 기동할 때 기다려야 하며, 네이티브 0대 자동 스케일링과는 다른 방식입니다.",
      command: "python deploy.py … --on-demand --apply",
    },
  };
  function setMode(mode) {
    const value = modes[mode];
    if (!value) return;
    const buttons = [...document.querySelectorAll("[data-mode]")];
    buttons.forEach(button => {
      const selected = button.dataset.mode === mode;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
    document.getElementById("mode-panel").setAttribute("aria-labelledby", `tab-${mode}`);
    document.getElementById("mode-state").textContent = value.state;
    document.getElementById("mode-summary").textContent = value.summary;
    document.getElementById("mode-note").textContent = value.note;
    document.getElementById("mode-command").textContent = value.command;
    const steps = document.getElementById("mode-steps");
    steps.replaceChildren();
    value.steps.forEach((text, index) => {
      if (index) { const arrow = document.createElement("b"); arrow.textContent = "→"; steps.append(arrow); }
      const span = document.createElement("span");
      const number = document.createElement("i");
      number.textContent = String(index + 1);
      span.append(number, document.createTextNode(text));
      steps.append(span);
    });
  }

  document.addEventListener("click", event => {
    const copy = event.target.closest("[data-copy]");
    if (copy) { void copyCode(copy); return; }
    if (event.target.closest("[data-open-search]")) { openSearch(); return; }
    if (event.target.closest("[data-close-search]")) { dialog.close(); return; }
    if (event.target.closest("[data-close-nav]")) { closeNav(); menuButton.focus(); return; }
    const mode = event.target.closest("[data-mode]");
    if (mode) { setMode(mode.dataset.mode); return; }
    const anchor = event.target.closest("a");
    if (!anchor) return;
    if (anchor.getAttribute("href") === "#main") {
      event.preventDefault();
      scrollTo({ top: 0, behavior: "instant" });
      main.focus({ preventScroll: true });
      return;
    }
    if (anchor.classList.contains("search-result")) dialog.close();
    if (anchor.getAttribute("href") === location.hash) {
      event.preventDefault();
      route();
    }
  });
  menuButton.addEventListener("click", () => {
    const open = document.body.classList.toggle("nav-open");
    menuButton.setAttribute("aria-expanded", String(open));
    menuButton.setAttribute("aria-label", open ? "메뉴 닫기" : "메뉴 열기");
    document.getElementById("sidebar").inert = !open && innerWidth <= 760;
    document.querySelector(".workspace").inert = open && innerWidth <= 760;
    if (open) document.querySelector(".sidebar [aria-current=page]")?.focus();
  });
  document.addEventListener("keydown", event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      openSearch();
    }
    if (event.key === "Escape" && document.body.classList.contains("nav-open")) {
      closeNav();
      menuButton.focus();
    }
    if (event.key === "Tab" && document.body.classList.contains("nav-open")) {
      const items = [...document.querySelectorAll(".sidebar a[href], .sidebar button")].filter(node => node.offsetParent !== null);
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    const tab = event.target.closest("[data-mode]");
    if (tab && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const mode = event.key === "Home" ? "warm" : event.key === "End" ? "on-demand" : tab.dataset.mode === "warm" ? "on-demand" : "warm";
      setMode(mode);
      document.getElementById(`tab-${mode}`).focus();
    }
  });
  input.addEventListener("input", renderSearch);
  dialog.addEventListener("click", event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener("close", () => {
    if (innerWidth <= 760 && !document.body.classList.contains("nav-open")) menuButton.focus({ preventScroll: true });
  });
  dialog.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      dialog.close();
      return;
    }
    const links = [...results.querySelectorAll("a")];
    if (!links.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      selectedSearch = (selectedSearch + (event.key === "ArrowDown" ? 1 : -1) + links.length) % links.length;
      links.forEach((link, index) => link.classList.toggle("is-selected", index === selectedSearch));
      links[selectedSearch].focus();
      links[selectedSearch].scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter" && event.target === input) {
      event.preventDefault();
      links[Math.max(0, selectedSearch)].click();
    }
  });
  document.getElementById("print-button").addEventListener("click", () => window.print());
  addEventListener("beforeprint", () => {
    printDetails = [...document.querySelectorAll(`#page-${currentPage} details:not([open])`)];
    printDetails.forEach(node => { node.open = true; });
  });
  addEventListener("afterprint", () => { printDetails.forEach(node => { node.open = false; }); });
  addEventListener("hashchange", route);
  addEventListener("resize", () => {
    if (innerWidth > 760 || !document.body.classList.contains("nav-open")) closeNav();
    updateScroll();
  });
  addEventListener("scroll", () => {
    if (!scrollPending) { scrollPending = true; requestAnimationFrame(updateScroll); }
  }, { passive: true });
  if (!/Mac|iPhone|iPad/.test(navigator.platform)) document.querySelector(".search-trigger kbd").textContent = "Ctrl K";
  route();
  document.documentElement.dataset.guideReady = "true";
})();
