const frame = document.querySelector('iframe[data-src]');
frame.src = frame.dataset.src + location.hash;
addEventListener('hashchange', () => { frame.src = frame.dataset.src + location.hash; });
