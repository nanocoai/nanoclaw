# Remove WebRouter Tool

On the Docker host, inspect the groups where the skill was applied:

```bash
ncl groups list
ncl groups config get --id <group-id>
```

For each selected group, remove the `webrouter` entry if it launches
`/opt/webrouter/launch.py`. Clear the image pin if it still points to the
skill's installation-scoped `webrouter` image. Skip either command when its
entry is already absent or the group has since moved to a different config.

```bash
ncl groups config remove-mcp-server --id <group-id> --name webrouter
printf '%s\n' '{"image_tag":null}' |
  ncl groups config update --id <group-id> --stdin-json
ncl groups restart --id <group-id>
ncl groups config get --id <group-id>
```

Verify the WebRouter registration is gone and the group follows the default
image, or keeps any different pin it now uses. After all groups stop using the
skill image, remove its tag if it is still present:

```bash
PROJECT_ROOT="$PWD"
source setup/lib/install-slug.sh
image="$(container_image_base):webrouter"
if docker image inspect "$image" >/dev/null 2>&1; then
  docker image rm "$image"
fi
```

Remove `/add-webrouter-tool` from your skill recipe if you recorded it there.
