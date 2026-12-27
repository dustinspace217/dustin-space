// The addresses of stylesheets, scripts and photos that change with their content,
// for the templates: {{ assetUrl.detailJs }}. See lib/versioned-assets.js. A function,
// so that the preview server asks again on every rebuild.
const { assetUrls } = require('../../lib/versioned-assets');

module.exports = () => assetUrls();
