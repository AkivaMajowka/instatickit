// Copy the install command.
for (const button of document.querySelectorAll("[data-copy]")) {
  button.addEventListener("click", async () => {
    const text = document.getElementById(button.dataset.copy)?.textContent ?? "";
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Select and copy";
    }
    setTimeout(() => (button.textContent = "Copy"), 2000);
  });
}

// The hero screenshot turns into the demo video, in place, when clicked.
const player = document.querySelector("button[data-video]");
function playDemo() {
  if (!player) return;
  const video = document.createElement("video");
  video.src = player.dataset.video;
  video.controls = true;
  video.autoplay = true;
  video.playsInline = true;
  video.width = 1440;
  video.height = 900;
  video.setAttribute("aria-label", "InstaticKit demo, two minutes");
  player.replaceWith(video);
  video.focus();
  video.play().catch(() => {});
}
player?.addEventListener("click", playDemo);
for (const link of document.querySelectorAll("[data-play]")) {
  link.addEventListener("click", (event) => {
    event.preventDefault();
    document.getElementById("demo")?.scrollIntoView({ behavior: "smooth", block: "center" });
    playDemo();
  });
}
