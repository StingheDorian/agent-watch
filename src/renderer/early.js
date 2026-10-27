// Runs before the first paint: marks pop-up windows so they never flash the
// main layout while the rest of the scripts load.
try {
	const mode = localStorage.getItem('aw.theme') || 'light';
	const valid = ['light', 'dark', 'system'].includes(mode) ? mode : 'light';
	const root = document.documentElement;
	root.dataset.theme = valid === 'system' && matchMedia('(prefers-color-scheme: dark)').matches ? 'system-dark' : valid;
	if (/[?&]popout=/.test(location.search)) root.classList.add('popout');
	if (!root.__awThemeListener) {
		root.__awThemeListener = true;
		matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (event) => {
			if ((localStorage.getItem('aw.theme') || 'light') === 'system') root.dataset.theme = event.matches ? 'system-dark' : 'system';
		});
	}
} catch {
	if (/[?&]popout=/.test(location.search)) document.documentElement.classList.add('popout');
}
