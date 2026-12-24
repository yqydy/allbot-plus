import importlib.util
import logging

logger = logging.getLogger(__name__)

# Check dependencies to prevent users from not installing
# Left is the import name, right is the dependency name.
#
# skybot-kit extraction note: upstream treated every platform SDK as a hard
# requirement, which makes a standalone install refuse to boot when a single
# optional adapter SDK is absent. The list is now split:
#   required_deps  -> missing => refuse to start (kernel cannot import)
#   optional_deps  -> missing => warn and continue (adapters load lazily from
#                     the discover manifests; alternative DB/vector backends
#                     are selected by config)
required_deps = {
    'requests': 'requests',
    'openai': 'openai',
    'anthropic': 'anthropic',
    'colorlog': 'colorlog',
    'PIL': 'pillow',
    'tiktoken': 'tiktoken',
    'yaml': 'pyyaml',
    'aiohttp': 'aiohttp',
    'psutil': 'psutil',
    'async_lru': 'async-lru',
    'ollama': 'ollama',
    'quart': 'quart',
    'quart_cors': 'quart-cors',
    'sqlalchemy': 'sqlalchemy[asyncio]',
    'aiosqlite': 'aiosqlite',
    'aiofiles': 'aiofiles',
    'aioshutil': 'aioshutil',
    'argon2': 'argon2-cffi',
    'jwt': 'pyjwt',
    'cryptography': 'cryptography',
    'certifi': 'certifi',
    'mcp': 'mcp',
    'sqlmodel': 'sqlmodel',
    'litellm': 'litellm',
    'xxhash': 'xxhash',
}

optional_deps = {
    'dashscope': 'dashscope',
    'asyncpg': 'asyncpg',
}


async def check_deps() -> list[str]:
    global required_deps, optional_deps

    missing_deps = []
    for dep in required_deps:
        # Use find_spec instead of __import__ to avoid actually loading
        # all modules into memory. find_spec only checks if the module
        # can be found, without executing module-level code.
        if importlib.util.find_spec(dep) is None:
            missing_deps.append(dep)

    for dep, package in optional_deps.items():
        if importlib.util.find_spec(dep) is None:
            logger.warning(
                'Optional dependency %s (%s) is not installed; the matching '
                'platform adapter or backend stays unavailable.',
                dep,
                package,
            )

    return missing_deps
