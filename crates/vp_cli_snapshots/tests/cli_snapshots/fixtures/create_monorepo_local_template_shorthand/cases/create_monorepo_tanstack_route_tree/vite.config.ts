const shared = { ignorePatterns: ["vendor/**"] };

export default {
  create: {
    templates: [
      { name: "starter", description: "TanStack app", template: "./packages/starter-template" },
    ],
  },
  fmt: {},
  lint: {
    ignorePatterns: shared.ignorePatterns,
    rules: { "unicorn/no-abusive-eslint-disable": "error" },
  },
};
