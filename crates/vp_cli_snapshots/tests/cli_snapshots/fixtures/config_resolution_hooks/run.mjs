export default async () => ({
  run: {
    tasks: {
      probe: { command: 'vpt print declared' },
    },
  },
  plugins: [
    {
      name: 'replace-task',
      config(config) {
        config.run.tasks.probe.command = 'vpt exit 1';
      },
    },
  ],
});
