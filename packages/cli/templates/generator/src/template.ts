import { createTemplate } from 'bingo';
import { z } from 'zod';

import pkgJson from '../package.json' with { type: 'json' };

const packageJsonSchema = z.looseObject({ name: z.string().optional() });

function readPackageJson(file: unknown) {
  const contents: unknown = Array.isArray(file) ? file[0] : file;
  if (typeof contents !== 'string') {
    return undefined;
  }
  try {
    const result = packageJsonSchema.safeParse(JSON.parse(contents));
    return result.success ? result.data : undefined;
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
    // Bingo neither prompts for this option nor reads it from the command
    // line. prepare() fills it in transition mode.
    packageJson: packageJsonSchema.optional().describe('Existing package.json'),
    // TODO: Add more options as needed
  },

  // Infer options from the files of an existing project, so
  // `vp create --transition` re-applies the template without arguments.
  // see https://www.create.bingo/build/apis/create-template#prepare
  prepare({ files }) {
    const packageJson = readPackageJson(files?.['package.json']);
    return { name: packageJson?.name, packageJson };
  },

  // Generate the files this template owns. `vp create --transition` writes
  // them again in an existing project.
  async produce({ options }) {
    return {
      // see https://www.create.bingo/build/concepts/creations#files
      files: {
        // Keep the fields of an existing package.json, and set the fields
        // that this template owns.
        'package.json': JSON.stringify(
          {
            name: options.name,
            version: '0.0.0',
            ...options.packageJson,
            type: 'module',
            // TODO: Add more package.json fields that this template owns
          },
          null,
          2,
        ),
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
  // project's own versions of these files.
  // see https://www.create.bingo/build/apis/create-template#setup
  async setup({ options }) {
    return {
      files: {
        src: {
          'index.ts': `export const name = '${options.name}';
`,
        },
      },
    };
  },
});
