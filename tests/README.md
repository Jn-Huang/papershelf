# Tests

```bash
cd tests && npm install && npm test
```

Runs the end-to-end suites in headless Chrome (needs network, about ten minutes) and ends with "All suites passed".

Run chosen suites with `node run.mjs <suite> [<suite>...]`, e.g. `node run.mjs unit-merge e2e-ui`. Suite names are the files listed in `run.mjs`.

Chrome is expected at `/Applications/Google Chrome.app`; set `CHROME=<path to binary>` otherwise.

Adversarial suites (not part of the default run): `node run.mjs adv`, about 15 minutes. Findings are in [ADVERSARIAL.md](ADVERSARIAL.md).
