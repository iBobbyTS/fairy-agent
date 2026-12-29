"""Display bounded tabular data in the chat that is running this Python code."""

import json
import math
from collections.abc import Mapping
from datetime import date, time
from itertools import islice
from pathlib import Path


_output = Path('/work/.fairy-display-tables.jsonl')
_max_bytes = 256 * 1024
_max_tables = 4
_max_rows = 200
_max_columns = 32
_max_cells = 8192
_table_count = 0
_cell_count = 0


def _take(values, limit, label):
    if isinstance(values, (str, bytes, Mapping)):
        raise TypeError(f'{label} must be an iterable of values')
    result = list(islice(values, limit + 1))
    if len(result) > limit:
        raise ValueError(f'{label} can have at most {limit} items')
    return result


def _text(value, limit, label):
    text = str(value)
    if len(text) > limit or len(text.encode('utf-8')) > limit:
        raise ValueError(f'{label} can have at most {limit} UTF-8 bytes')
    return text


def _cell(value):
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int):
        if -(2 ** 53 - 1) <= value <= 2 ** 53 - 1:
            return value
    elif isinstance(value, float):
        if not math.isfinite(value):
            return None
        if not value.is_integer() or abs(value) <= 2 ** 53 - 1:
            return value
    elif isinstance(value, (date, time)):
        return value.isoformat()
    else:
        scalar = getattr(value, 'item', None)
        if callable(scalar):
            try:
                converted = scalar()
            except (TypeError, ValueError):
                pass
            else:
                if converted is None or isinstance(converted, (bool, int, float, str, date, time)):
                    return _cell(converted)
    return _text(value, 2048, 'Cell text')


def display_table(rows, columns=None, *, title=None):
    """Display up to 200 sequence or mapping rows. Optionally set columns and title."""
    global _table_count, _cell_count
    if _table_count >= _max_tables:
        raise ValueError(f'A run can display at most {_max_tables} tables')
    records = _take(rows, _max_rows, 'Rows')
    headings = None if columns is None else _take(columns, _max_columns, 'Columns')
    if records and isinstance(records[0], Mapping):
        if headings is None:
            headings = _take(iter(records[0]), _max_columns, 'Columns')
        if not all(isinstance(row, Mapping) for row in records):
            raise TypeError('Use either mapping rows or sequence rows')
        records = [[row.get(key) for key in headings] for row in records]
    else:
        records = [_take(row, _max_columns, 'Row') for row in records]
        if headings is None and records:
            headings = [f'Column {index + 1}' for index in range(len(records[0]))]
    if not headings:
        raise ValueError('A table must have at least one column')
    if any(len(row) != len(headings) for row in records):
        raise ValueError('Each row must have the same number of values as the columns')
    cells = len(records) * len(headings)
    if _cell_count + cells > _max_cells:
        raise ValueError(f'A run can display at most {_max_cells} cells')
    data = {
        'columns': [_text(heading, 128, 'Column name') for heading in headings],
        'rows': [[_cell(value) for value in row] for row in records],
    }
    if title is not None:
        data['title'] = _text(title, 160, 'Table title')
    payload = (json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(',', ':')) + '\n').encode('utf-8')
    size = _output.stat().st_size if _output.exists() else 0
    if size + len(payload) + 1 > _max_bytes:
        raise ValueError('Displayed tables can occupy at most 256 KiB')
    with _output.open('ab') as stream:
        stream.write(payload)
    _table_count += 1
    _cell_count += cells


def display_dataframe(frame, *, title=None):
    """Display a pandas-style DataFrame. Such a frame supplies columns and itertuples."""
    if not hasattr(frame, 'columns') or not callable(getattr(frame, 'itertuples', None)):
        raise TypeError('Pass a DataFrame with columns and itertuples, or use display_table for rows')
    display_table(frame.itertuples(index=False, name=None), frame.columns, title=title)
