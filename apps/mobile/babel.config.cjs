/**
 * Metro makes every module strict once Babel is done, so in the app a write to a
 * frozen object throws. Jest has no such step, and the same write would pass a
 * test unnoticed.
 */
const strictModules = ({ types }) => ({
  visitor: {
    Program({ node }) {
      const isStrict = node.directives.some(({ value }) => value.value === "use strict");
      if (node.sourceType === "module" && !isStrict) {
        node.directives.push(types.directive(types.directiveLiteral("use strict")));
      }
    },
  },
});

module.exports = (api) => {
  const inJest = api.caller((caller) => caller?.bundler === "jest");
  return { presets: ["babel-preset-expo"], plugins: inJest ? [strictModules] : [] };
};
