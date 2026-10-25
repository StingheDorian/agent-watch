// Runs before the first paint: marks pop-up windows so they never flash the
// main layout while the rest of the scripts load.
if (/[?&]popout=/.test(location.search)) document.documentElement.classList.add('popout');
