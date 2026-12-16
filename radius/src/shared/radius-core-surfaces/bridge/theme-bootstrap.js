/* eslint-disable */
(() => {
  const STORAGE_KEY = 'radius:internal-page:appearance:v1';
  const DEFAULT_COLOR_HEX = '#7BD3A0';
  const root = document.documentElement;
  const toRecord = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const normalizeTheme = (value) => value === 'dark' || value === 'light' ? value : null;
  const normalizeHex = (value) => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return /^#?[\da-f]{3}([\da-f]{3})?$/i.test(trimmed)
      ? (trimmed.startsWith('#') ? trimmed : '#' + trimmed)
      : null;
  };
  const readStored = () => {
    try {
      return toRecord(JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}'));
    } catch (_) {
      return {};
    }
  };
  const readQuery = () => {
    const params = new URLSearchParams(window.location.search);
    const state = {};
    const theme = normalizeTheme(params.get('radiusTheme'));
    if (theme) state.theme = theme;
    const colorHex = normalizeHex(params.get('radiusColorHex'));
    if (colorHex) state.colorHex = colorHex;
    const offTheRecord = params.get('radiusOffTheRecord');
    if (offTheRecord === '1' || offTheRecord === 'true') state.offTheRecord = true;
    if (offTheRecord === '0' || offTheRecord === 'false') state.offTheRecord = false;
    return state;
  };
  const hexToRgbTriplet = (hex) => {
    const normalized = normalizeHex(hex) || DEFAULT_COLOR_HEX;
    let body = normalized.slice(1);
    if (body.length === 3) {
      body = body.split('').map((ch) => ch + ch).join('');
    }
    const red = parseInt(body.slice(0, 2), 16);
    const green = parseInt(body.slice(2, 4), 16);
    const blue = parseInt(body.slice(4, 6), 16);
    return red + ', ' + green + ', ' + blue;
  };
  const systemTheme = () => {
    try {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch (_) {
      return 'light';
    }
  };
  const apply = (state) => {
    const theme = normalizeTheme(state.theme) || systemTheme();
    root.dataset.theme = theme;
    root.classList.toggle('dark', theme === 'dark');
    if (state.offTheRecord === true || state.offTheRecord === false) {
      root.dataset.privateBrowsing = state.offTheRecord ? 'true' : 'false';
    }
    root.style.setProperty('--newtab-halo-rgb', hexToRgbTriplet(state.colorHex));
  };
  const persist = (patch) => {
    const current = readStored();
    const next = Object.assign({}, current, toRecord(patch));
    const theme = normalizeTheme(next.theme);
    if (theme) next.theme = theme;
    const colorHex = normalizeHex(next.colorHex);
    if (colorHex) next.colorHex = colorHex;
    if (next.offTheRecord !== true) next.offTheRecord = false;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch (_) {}
    apply(next);
  };

  const query = readQuery();
  // Electron reflects the active appearance preference through matchMedia.
  // A complete birth profile already supplies the remaining two fields.
  if (query.colorHex && typeof query.offTheRecord === 'boolean') {
    if (query.offTheRecord) query.theme = 'dark';
    apply(query);
  } else {
    apply(Object.assign({}, readStored(), query));
  }
  Object.defineProperty(window, '__radiusPersistInternalPageAppearance', {
    configurable: true,
    enumerable: false,
    writable: false,
    value: persist
  });
})();
