export default {
  lint: {
    jsPlugins: ["./slow-lint.js"],
    rules: { "slow/wait": "error" },
  },
};
