# Remove CalDAV Tool

Every step is safe to re-run.

## 1. Unregister the server

For each group whose `ncl groups config get --id <group-id>` shows `caldav`:

```bash
ncl groups config remove-mcp-server --id <group-id> --name caldav
```

## 2. Remove the package and its guard

```bash
rm -f src/caldav-manifest.test.ts
```

Remove the `caldav-mcp` object from `container/cli-tools.json`, keep the JSON valid, and rebuild:

```bash
./container/build.sh
```

Then restart each group from step 1:

```bash
ncl groups restart --id <group-id>
```

## 3. Delete the password

```bash
onecli secrets list --fields id,name
onecli secrets delete --id <secret-id>
```

The user can also revoke the app password at their calendar provider.
