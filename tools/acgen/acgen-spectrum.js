export default async function loadSpectrum() {
  /* eslint-disable import/no-unresolved -- Browser ESM packages; no local build. */
  await Promise.all([
    import('https://esm.sh/@spectrum-web-components/theme@1.12.0/sp-theme.js'),
    // Load explicitly: CDN optimization can omit the fragments' core side-effect import.
    import('https://esm.sh/@spectrum-web-components/theme@1.12.0/core.js'),
    import('https://esm.sh/@spectrum-web-components/theme@1.12.0/theme-light.js'),
    import('https://esm.sh/@spectrum-web-components/theme@1.12.0/scale-medium.js'),
    import('https://esm.sh/@spectrum-web-components/button@1.12.0/sp-button.js'),
    import('https://esm.sh/@spectrum-web-components/textfield@1.12.0/sp-textfield.js'),
    import('https://esm.sh/@spectrum-web-components/checkbox@1.12.0/sp-checkbox.js'),
    import('https://esm.sh/@spectrum-web-components/field-label@1.12.0/sp-field-label.js'),
    import('https://esm.sh/@spectrum-web-components/divider@1.12.0/sp-divider.js'),
    import('https://esm.sh/@spectrum-web-components/progress-circle@1.12.0/sp-progress-circle.js'),
  ]);
  /* eslint-enable import/no-unresolved */
}
