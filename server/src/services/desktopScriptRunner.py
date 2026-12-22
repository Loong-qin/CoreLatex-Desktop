"""Trusted bootstrap loaded in the already restricted Windows process."""
import os
import runpy
import sys

if __name__ == "__main__":
    # Keep the standard library first. Use the project's read-only packages
    # before bundled third-party defaults, without enabling site or .pth hooks.
    packages = os.environ.pop("CORELATEX_PYTHON_SITE", None)
    if packages:
        index = next((i for i, entry in enumerate(sys.path)
                      if os.path.basename(entry).casefold() == "site-packages"), len(sys.path))
        sys.path.insert(index, packages)
    sys.argv.pop(0)
    if sys.argv[0] == "-c":
        code = sys.argv.pop(1)
        sys.path.insert(0, os.getcwd())
        exec(compile(code, "<string>", "exec"), {"__name__": "__main__"})
    else:
        sys.path.insert(0, os.path.dirname(sys.argv[0]))
        runpy.run_path(sys.argv[0], run_name="__main__")
