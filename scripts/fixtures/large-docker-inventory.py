"""Exercise the SSH collector with a read-only Docker API fixture."""
import json
from pathlib import Path
import sys


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import sample_docker_host as collector


images = [{"Id": f"sha256:{i:064x}", "RepoTags": [f"example/service:{i}"], "Size": i + 1}
          for i in range(525)]
containers = [
    {"Id": f"{i:064x}", "Names": [f"/service-{i}"], "State": "exited",
     "ImageID": images[i]["Id"], "Image": images[i]["RepoTags"][0],
     "Mounts": [{"Type": "volume", "Destination": f"/srv/data-{n}"} for n in range(74)] if i == 377 else []}
    for i in range(378)
]

responses = {"/version": {"Version": "24.0.9"},
             "/images/json?all=1": images, "/containers/json?all=1": containers}
collector.docker_read = responses.__getitem__
inventory, entries = collector.docker_lists(include_mounts=True)
collector.add_docker_evidence(inventory, entries, include_mounts=True)
print(json.dumps(inventory, separators=(",", ":")))
