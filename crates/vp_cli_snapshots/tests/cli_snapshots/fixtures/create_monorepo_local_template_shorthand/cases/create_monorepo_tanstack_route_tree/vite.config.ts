const shared = { ignorePatterns: ["vendor/**"] };

export default {
  create: {
    templates: [
      { name: "starter", description: "TanStack app", template: "./packages/starter-template" },
    ],
  },
  fmt: { singleQuote: true },
  lint: {
    ignorePatterns: shared.ignorePatterns,
    rules: { "unicorn/no-abusive-eslint-disable": "error" },
  },
};
