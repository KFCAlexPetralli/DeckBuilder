from os import walk
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile


PROJECT = Path(__file__).resolve().parent
ARCHIVE = PROJECT.parent / "MoxLocal.zip"
EXCLUDED_DIRECTORIES = {".git", ".venv", "__pycache__", "instance"}


def project_files():
    for directory, subdirectories, files in walk(PROJECT):
        folder = Path(directory)
        subdirectories[:] = sorted(
            name for name in subdirectories
            if name not in EXCLUDED_DIRECTORIES and (folder / name).resolve() == folder / name
        )
        for name in sorted(files):
            path = folder / name
            lower_name = name.lower()
            if lower_name == ".env" or lower_name.startswith(".env.") or path.suffix.lower() in {".pyc", ".zip"}:
                continue
            if path.is_file() and path.resolve() == path:
                yield path


def build_archive():
    with NamedTemporaryFile(dir=ARCHIVE.parent, prefix=".moxlocal-", suffix=".tmp", delete=False) as handle:
        temporary = Path(handle.name)
    try:
        with ZipFile(temporary, "w", compression=ZIP_DEFLATED) as archive:
            for path in project_files():
                archive.write(path, path.relative_to(PROJECT).as_posix())
        temporary.replace(ARCHIVE)
    finally:
        temporary.unlink(missing_ok=True)
    print(ARCHIVE)


if __name__ == "__main__":
    build_archive()
