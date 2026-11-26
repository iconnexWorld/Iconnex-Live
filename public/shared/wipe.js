// Both OBS and the Control Panel play the same artwork and keyframes.
function mountLogoWipe(container) {
  const layer = document.createElement('div');
  layer.className = 'ix-wipe';
  layer.setAttribute('aria-hidden', 'true');
  layer.innerHTML = '<div class="w1"></div><div class="w2"><img class="mark" src="/brand/mark-white.png" alt=""><img class="word" src="/brand/wordmark-white.png" alt=""><div class="sponsor"><img alt=""></div></div>';
  layer.querySelector('.sponsor').hidden = true;
  container.appendChild(layer);
  layer.addEventListener('animationend', (event) => {
    if (event.animationName === 'ix-wipe-w1') layer.classList.remove('play');
  });

  let playId = 0;
  const sponsor = layer.querySelector('.sponsor');
  return {
    // Booth Partner logo under ours ('' hides it).
    setSponsor(src) {
      sponsor.hidden = !src;
      if (src && sponsor.firstChild.getAttribute('src') !== src) sponsor.firstChild.src = src;
    },
    async play(blue, holdCover) {
      const id = ++playId;
      if (blue) layer.style.setProperty('--blue', blue);
      if (layer.classList.contains('play')) {
        layer.classList.remove('play');
        void layer.offsetWidth;
      }
      layer.classList.add('play');
      if (!holdCover) return;
      // Keep the old monitor frame covered until its clean replacement is ready.
      const animations = layer.getAnimations({ subtree: true });
      if (!animations.length) return;
      await new Promise((resolve) => {
        const waitForCover = () => {
          if (id !== playId || animations[0].playState === 'idle' || animations[0].currentTime >= 450) return resolve();
          requestAnimationFrame(waitForCover);
        };
        requestAnimationFrame(waitForCover);
      });
      if (id !== playId || animations[0].playState === 'idle') return;
      for (const animation of animations) {
        animation.pause();
        animation.currentTime = 450;
      }
      try {
        await holdCover();
      } finally {
        if (id === playId) for (const animation of animations) animation.play();
      }
    }
  };
}
