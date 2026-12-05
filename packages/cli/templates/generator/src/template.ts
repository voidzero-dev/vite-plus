import { createTemplate } from 'bingo';
import { z } from 'zod';

import pkgJson from '../package.json' with { type: 'json' };

const packageJsonSchema = z.object({ name: z.string().optional() });

function readPackageName(file: unknown) {
  const contents: unknown = Array.isArray(file) ? file[0] : file;
  if (typeof contents !== 'string') {
    return undefined;
  }
  try {
    const result = packageJsonSchema.safeParse(JSON.parse(contents));
    return result.success ? result.data.name : undefined;
  } catch {
    return undefined;
  }
}

export default createTemplate({
  about: {
    name: pkgJson.name,
    description: pkgJson.description,
  },

  // Define your options using Zod schemas
  options: {
    name: z.string().describe('Package name'),
    // TODO: Add more options as needed
  },

  // Infer options from the files of an existing project, so
  // `vp create --transition` re-applies the template without arguments.
  // see https://www.create.bingo/build/apis/create-template#prepare
  prepare({ files }) {
    return {
      name: readPackageName(files?.['package.json']),
    };
  },

  // Generate the files this template owns. `vp create --transition` writes
  // them again in an existing project.
  async produce() {
    return {
      // see https://www.create.bingo/build/concepts/creations#files
      files: {
        'tsconfig.json': JSON.stringify(
          {
            compilerOptions: {
              declaration: true,
              esModuleInterop: true,
              module: 'NodeNext',
              moduleResolution: 'NodeNext',
              outDir: 'lib',
              rootDir: 'src',
              skipLibCheck: true,
              strict: true,
              target: 'ES2022',
            },
            include: ['src'],
          },
          null,
          2,
        ),
        // TODO: Add more files
      },
      // see https://www.create.bingo/build/concepts/creations#scripts
      scripts: [
        // Optional: Add scripts to run after generation
      ],
      // see https://www.create.bingo/build/concepts/creations#suggestions
      suggestions: [
        // Optional: Add suggestions for users
      ],
    };
  },

  // Generate the starting files of a new project. A transition keeps the
  // project's own versions of these files. To update one of them, infer its
  // content as an option in prepare() and write it in produce().
  // see https://www.create.bingo/build/apis/create-template#setup
  async setup({ options }) {
    return {
      files: {
        'package.json': JSON.stringify(
          {
            name: options.name,
            version: '0.0.0',
            type: 'module',
            // TODO: Add more package.json fields
          },
          null,
          2,
        ),
        src: {
          'index.ts': `export const name = '${options.name}';
`,
        },
      },
    };
  },
});
