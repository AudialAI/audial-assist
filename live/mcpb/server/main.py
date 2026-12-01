"""Entry point of the Claude Desktop extension.

The package itself sits beside this file (server/audial_live), so Python finds it without any install step; the
dependencies come from ../pyproject.toml, which the host installs with uv. With no arguments this runs the MCP
server on stdio. `install` and `doctor` also work (see the extension's README): they are the same commands as the
`audial-live` program.
"""
from audial_live.cli import main

if __name__ == "__main__":
    main()
