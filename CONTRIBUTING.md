# Contributing

谢谢你愿意改 test-receipt。它保持零依赖，版本号由维护者在发布时再改。

Thanks for looking at test-receipt. It stays dependency-free. The maintainer changes the version number when publishing.

## Develop

You need Node.js 18 or newer, git, and bash (`script/demo.sh`). There is no install step.

```bash
npm test
bash script/demo.sh
```

`npm test` runs `node --test`.

## Pull requests

- Describe the behavior you changed. English is fine, and a short Chinese summary helps.
- Keep the README (both languages) and `skills/test-receipt/SKILL.md` in step with the code when behavior changes.
- Do not add a runtime dependency.
- Do not bump `version` in `package.json` unless the maintainer asked for a release.

## Bugs

Include the Node.js version, the command you ran, and whether the directory is a git repository. Do not paste a receipt if `outputTail` may contain secrets.
