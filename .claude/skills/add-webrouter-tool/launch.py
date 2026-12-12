"""Start MCP with only the gateway network settings and an empty home."""

import os
import sys


if __name__ == "__main__":
    env = {
        name: os.environ[name]
        for name in ("HTTPS_PROXY", "https_proxy", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE")
        if os.environ.get(name)
    }
    home = "/opt/webrouter/home"
    env.update(HOME=home, PATH="/usr/bin:/bin")
    os.chdir(home)
    os.execve(sys.executable, [sys.executable, "-I", "/opt/webrouter/server.py"], env)
