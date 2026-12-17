# Cross-repository fixtures

`dsh-remote-host/REVISION` identifies the exact source snapshot used by the
Gateway’s default test job. It contains the real Bridge transport and the
generated DSH client and notifications plugins. Refresh it from a reviewed
revision when updating a device contract.

From the Web checkout, with `revision` set to a reviewed commit in the sibling
repository:

```sh
git -C ../dsh-remote-host archive "$revision" \
  integrations/dsh/mac/bridge.mjs integrations/dsh/mac/port-forward.mjs \
  integrations/dsh/plugin/client.js integrations/dsh/plugin/notifications.js |
  tar -xf - -C tests/fixtures/dsh-remote-host
git -C ../dsh-remote-host rev-parse "$revision" > tests/fixtures/dsh-remote-host/REVISION
```

Use `DSH_REMOTE_HOST_ROOT` to verify a candidate Bridge against this Gateway
before changing the fixture pin.
