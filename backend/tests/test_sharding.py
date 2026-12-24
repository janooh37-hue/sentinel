"""A file that no shard selects would silently stop running in CI."""

import pytest

from tests import sharding


@pytest.mark.parametrize("count", [1, 4, 5, 6])
def test_every_file_runs_on_exactly_one_shard(count):
    files = [*sharding.test_files(), "test_not_recorded_yet.py"]
    shards = sharding.split(files, count)

    assert len(shards) == count
    assert all(shards)
    assert sorted(file for shard in shards for file in shard) == sorted(files)


@pytest.mark.parametrize("value", ["0/5", "6/5", "5", "a/b", "1/5/2"])
def test_a_wrong_shard_is_refused(value):
    with pytest.raises(pytest.UsageError):
        sharding.parse(value)
