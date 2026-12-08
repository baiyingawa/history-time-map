"""Validate the editable atlas data and export an HTTP-served site."""

import argparse
import json
import math
from pathlib import Path, PurePosixPath
import re
import shutil
from urllib.parse import urlsplit


SOURCE = Path(__file__).resolve().parent
OUTPUT = SOURCE.parent / '发布' / 'history-map'
UI_FILES = ('index.html', 'atlas.css', 'effects.js', 'atlas.js')
TOPIC_FILES = (
    'topic.json', 'geography.json', 'evidence.json', 'articles.json', 'illustrations.json',
    'map/map-data.json', 'map/map-build.json', 'map/LICENSE',
)
RESOURCE_ATTRIBUTES = ('href="atlas.css"', 'src="effects.js"', 'src="atlas.js"', 'data-root="data/"')
ID_PATTERN = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*')
IMAGE_SUFFIXES = {'.avif', '.gif', '.jpeg', '.jpg', '.png', '.webp'}
EFFECT_PRESETS = {'war', 'battle', 'contest', 'independence', 'succession', 'capital', 'uprising', 'defect'}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_json(path):
    return json.loads((SOURCE / path).read_text(encoding='utf-8'))


def is_text(value):
    return isinstance(value, str) and bool(value.strip())


def is_web_url(value):
    if not is_text(value):
        return False
    url = urlsplit(value)
    return url.scheme in ('http', 'https') and bool(url.hostname)


def validate_fields(record, fields, label):
    for field in fields:
        require(is_text(record.get(field)), f'{label}.{field} requires nonempty text')


def validate_strings(values, label):
    require(isinstance(values, list) and all(map(is_text, values)), f'{label} requires a text array')


def validate_point(point, label):
    require(
        isinstance(point, list) and len(point) == 2
        and type(point[0]) in (int, float) and -180 <= point[0] <= 180
        and type(point[1]) in (int, float) and -90 <= point[1] <= 90,
        f'{label} requires [longitude, latitude]',
    )


def index_events(records, label):
    require(isinstance(records, list) and records, f'{label}.events requires a nonempty array')
    indexed = {}
    for record in records:
        event_id = record.get('id')
        require(isinstance(event_id, str) and ID_PATTERN.fullmatch(event_id), f'{label} has invalid event ID {event_id!r}')
        require(event_id not in indexed, f'{label} has duplicate event ID {event_id!r}')
        indexed[event_id] = record
    return indexed


def validate_events(evidence, articles, min_year, max_year):
    events = index_events(evidence['events'], 'evidence.json')
    explanations = index_events(articles['events'], 'articles.json')
    missing_articles = sorted(events.keys() - explanations.keys())
    unknown_articles = sorted(explanations.keys() - events.keys())
    require(not (missing_articles or unknown_articles),
            f'articles.json ID mismatch: missing {missing_articles}, unknown {unknown_articles}')
    validate_fields(articles, ('model',), 'articles.json')

    for event_id, event in events.items():
        label = f'evidence.json: {event_id}'
        year = event.get('year')
        require(type(year) is int and min_year <= year <= max_year, f'{label} has invalid year {year!r}')
        validate_fields(event, ('title', 'category'), label)
        for field in ('date', 'caution'):
            require(event.get(field) is None or is_text(event[field]), f'{label}.{field} must be text or null')
        validate_strings(event['places'], f'{label}.places')
        validate_strings(event['facts'], f'{label}.facts')
        locations = [event['location'], *event.get('mapPlaces', [])]
        require(is_web_url(event['location'].get('sourceUrl')), f'{label}.location requires a source URL')
        for place in locations:
            validate_fields(place, ('name', 'precision'), f'{label} location')
            validate_point(place['coordinates'], f'{label} location')
            if 'sourceUrl' in place:
                require(is_web_url(place['sourceUrl']), f'{label} has an invalid location source URL')
        sources = event['sources']
        require(isinstance(sources, list) and sources, f'{label} requires source records')
        for source in sources:
            require(isinstance(source, list) and len(source) in (2, 3), f'{label} has an invalid source row')
            validate_strings(source, f'{label} source row')
            require(is_web_url(source[1]), f'{label} has an invalid source URL')

        article = explanations[event_id]
        label = f'articles.json: {event_id}'
        validate_fields(article, ('summary', 'mapNote'), label)
        validate_strings(article['paragraphs'], f'{label}.paragraphs')
        require(article['paragraphs'], f'{label}.paragraphs requires content')
        indexes = article['sourceIndexes']
        require(isinstance(indexes, list) and indexes
                and all(type(index) is int and 0 <= index < len(sources) for index in indexes),
                f'{label}.sourceIndexes must reference evidence.json sources by zero-based index')
    return events


def validate_illustrations(root, illustrations, events):
    require(isinstance(illustrations, dict), 'illustrations.json must map event IDs to image lists')
    files = set()
    images_root = (SOURCE / root / 'images').resolve()
    require(images_root.is_relative_to((SOURCE / root).resolve()), 'The images directory must be within the topic')
    for event_id, items in illustrations.items():
        label = f'illustrations.json: {event_id}'
        require(event_id in events, f'{label} references an unknown event')
        require(isinstance(items, list) and items, f'{label} requires a nonempty image list')
        for item in items:
            validate_fields(item, ('file', 'title', 'kind', 'credit', 'license'), label)
            require(is_web_url(item.get('url')), f'{label} requires an image source URL')
            if 'licenseUrl' in item:
                require(is_web_url(item['licenseUrl']), f'{label} has an invalid license URL')
            if 'edits' in item:
                require(isinstance(item['edits'], str), f'{label}.edits must be text')
            filename = item['file']
            parts = filename.split('/')
            require(parts[0] == 'images' and len(parts) > 1
                    and all(part not in ('.', '..') and re.fullmatch(r'[\w .-]+', part) for part in parts[1:]),
                    f'{label} has an invalid image path {filename!r}')
            path = root / PurePosixPath(filename)
            image = (SOURCE / path).resolve()
            require(path.suffix.lower() in IMAGE_SUFFIXES and image.is_relative_to(images_root)
                    and image.is_file() and image.stat().st_size > 0, f'{label} cannot read image {filename!r}')
            files.add(path)
    return files


def validate_geography(geography, events):
    scale = geography['longitudeScale']
    require(type(scale) in (int, float) and math.isfinite(scale) and scale > 0,
            'geography.json.longitudeScale must be a positive number')
    territories = geography['territories']
    for key, territory in territories.items():
        label = f'geography.json.territories.{key}'
        for field in ('fill', 'edge', 'ink'):
            require(re.fullmatch(r'#[0-9a-fA-F]{6}', territory[field]), f'{label}.{field} requires a hex color')
        validate_point(territory['label'], f'{label}.label')
        for item in territory.get('names', []):
            require(type(item.get('through')) is int and is_text(item.get('name')), f'{label} has an invalid name override')
        for item in territory.get('labels', []):
            require(type(item.get('through')) is int, f'{label} has an invalid label override')
            validate_point(item['xy'], f'{label}.labels')
    for city in geography['cities']:
        validate_fields(city, ('name',), 'geography.json city')
        label = f'geography.json city {city["name"]}'
        validate_point(city['xy'], label)
        require(type(city['from']) is int and type(city['to']) is int and city['from'] <= city['to'],
                f'{label} has an invalid year range')
        if 'capital' in city:
            capital = city['capital']
            ranges = capital['ranges']
            require(isinstance(ranges, list) and all(isinstance(span, list) and len(span) == 2
                    and all(type(year) is int for year in span) and city['from'] <= span[0] <= span[1] <= city['to']
                    for span in ranges), f'{label} has invalid capital ranges')
            for option in ('includeEvents', 'excludeEvents'):
                event_ids = capital.get(option, [])
                validate_strings(event_ids, f'{label}.capital.{option}')
                for event_id in event_ids:
                    require(event_id in events and city['from'] <= events[event_id]['year'] <= city['to'],
                            f'{label} references an unknown or out-of-range event {event_id!r}')
    for water in geography['waters']:
        validate_fields(water, ('name',), 'geography.json water')
        validate_point(water['xy'], f'geography.json water {water["name"]}')
        require(water['kind'] in ('sea', 'river'), f'geography.json water {water["name"]} has an invalid kind')
    return territories


def validate_map(map_data, config, territories, min_year, max_year):
    require(map_data['bounds'] == config['bounds'] and map_data['credits'] == config['credits'],
            'Map bounds or credits changed. Regenerate map-data.json with build-map.py')
    unknown_polities = set(config['polities'].values()) - territories.keys()
    require(not unknown_polities, f'map-build.json references unknown polities: {sorted(unknown_polities)}')
    stages = map_data['stages']
    require(stages and len(stages) == len(config['stages']), 'Map stages changed. Regenerate map-data.json with build-map.py')
    stage_by_year = {}
    for stage, spec in zip(stages, config['stages']):
        require(stage['id'] == spec['snapshot'] and all(stage[key] == spec[key] for key in ('from', 'to', 'label')),
                f'Map stage {stage["id"]} changed. Regenerate map-data.json with build-map.py')
        require(type(stage['from']) is int and type(stage['to']) is int and stage['from'] <= stage['to'],
                f'Map stage {stage["id"]} has invalid years')
        for year in range(stage['from'], stage['to'] + 1):
            require(year not in stage_by_year, f'Map stages overlap in {year}')
            stage_by_year[year] = stage
        for region in stage['regions']:
            require(region['polity'] in territories, f'Map region {region["name"]} references unknown polity {region["polity"]!r}')
        for change in stage['changes']:
            require(change['fromPolity'] in territories and change['toPolity'] in territories,
                    f'Map stage {stage["id"]} has a change referencing an unknown polity')
    require(all(year in stage_by_year for year in range(min_year, max_year + 1)),
            'Map stages must cover the topic year range')
    return stage_by_year


def validate_topic(topic, events, stage_by_year):
    minimum, maximum = topic['minYear'], topic['maxYear']
    validate_fields(topic, ('name',), 'topic.json')
    validate_fields(topic['notes'], ('snapshots', 'geography'), 'topic.json.notes')
    for year in (topic['defaultYear'], *topic['ticks']):
        require(type(year) is int and minimum <= year <= maximum, f'topic.json references invalid year {year!r}')
    for event_id in (*topic['milestones'], *topic['aliases']['events'].values(), *topic['effects']):
        require(event_id in events, f'topic.json references unknown event {event_id!r}')
    for year, event_id in topic['defaultEventsByYear'].items():
        require(event_id in events and year == str(events[event_id]['year']),
                f'topic.json.defaultEventsByYear {year} references invalid event {event_id!r}')
    starts = [period['from'] for period in topic['periods']]
    require(starts and starts[0] == minimum
            and all(type(year) is int and minimum <= year <= maximum for year in starts)
            and starts == sorted(set(starts)), 'topic.json.periods must start at minYear and be sorted by distinct years')
    for period in topic['periods']:
        validate_fields(period, ('name',), 'topic.json period')
    for key in ('snapshotOverrides', 'transitionYears'):
        for year, target in topic[key].items():
            require(str(int(year)) == year and int(year) in stage_by_year
                    and type(target) is int and target in stage_by_year,
                    f'topic.json.{key} references invalid map year {year!r} or {target!r}')
    for year in topic['transitionYears']:
        require(stage_by_year[int(year)]['from'] == int(year), f'topic.json.transitionYears {year} must start a map stage')
    for event_id, effect in topic['effects'].items():
        label = f'topic.json.effects.{event_id}'
        validate_fields(effect, ('preset',), label)
        require(effect['preset'] in EFFECT_PRESETS, f'{label} references unknown preset {effect["preset"]!r}')
        if 'fromPolity' in effect or 'toPolity' in effect:
            year = events[event_id]['year']
            stage = stage_by_year[topic['snapshotOverrides'].get(str(year), year)]
            transition = topic['transitionYears'].get(str(stage['from']), stage['from'])
            require(year == transition and any(change['fromPolity'] == effect.get('fromPolity')
                    and change['toPolity'] == effect.get('toPolity') for change in stage['changes']),
                    f'{label} has no corresponding transfer in the displayed map stage')


def validate():
    catalog_path = Path('data/catalog.json')
    require((SOURCE / catalog_path).resolve().is_relative_to(SOURCE), 'data/catalog.json must be within the source directory')
    topic_id = read_json(catalog_path)['activeTopic']
    require(isinstance(topic_id, str) and ID_PATTERN.fullmatch(topic_id), 'data/catalog.json has an invalid activeTopic ID')
    root = Path('data') / topic_id
    for path in (*map(Path, UI_FILES), *(root / filename for filename in TOPIC_FILES)):
        source_path = (SOURCE / path).resolve()
        require(source_path.is_relative_to(SOURCE) and source_path.is_file(), f'Cannot read {path.as_posix()}')
    require((SOURCE / root / 'map/LICENSE').stat().st_size > 0, f'{root.as_posix()}/map/LICENSE is empty')

    topic = read_json(root / 'topic.json')
    minimum, maximum = topic['minYear'], topic['maxYear']
    require(type(minimum) is int and type(maximum) is int and minimum < maximum, 'topic.json has an invalid year range')
    events = validate_events(read_json(root / 'evidence.json'), read_json(root / 'articles.json'), minimum, maximum)
    images = validate_illustrations(root, read_json(root / 'illustrations.json'), events)
    territories = validate_geography(read_json(root / 'geography.json'), events)
    map_data = read_json(root / 'map/map-data.json')
    stages = validate_map(map_data, read_json(root / 'map/map-build.json'), territories, minimum, maximum)
    validate_topic(topic, events, stages)

    files = [*map(Path, UI_FILES), catalog_path, *(root / filename for filename in TOPIC_FILES), *sorted(images)]
    print(f'Validated {topic_id}: {len(events)} events, {len(images)} images, {len(map_data["stages"])} map stages.')
    return files


def export(output, files, resource_base):
    output = output.resolve()
    require(not output.is_relative_to(SOURCE) and not SOURCE.is_relative_to(output),
            'The export directory must be separate from the source directory')
    html = (SOURCE / 'index.html').read_text(encoding='utf-8')
    for attribute in RESOURCE_ATTRIBUTES:
        require(html.count(attribute) == 1, f'index.html requires one {attribute} attribute')
        html = html.replace(attribute, attribute.replace('="', f'="{resource_base}', 1))
    for file in files:
        destination = output / file
        require(destination.resolve().is_relative_to(output), f'Export path leaves the output directory: {file}')
        destination.parent.mkdir(parents=True, exist_ok=True)
        if file == Path('index.html'):
            destination.write_text(html, encoding='utf-8')
        else:
            shutil.copyfile(SOURCE / file, destination)
    print(f'Exported {len(files)} files to {output}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='validate data without exporting')
    parser.add_argument('--output', type=Path, default=OUTPUT, help='export directory (default: 发布/history-map)')
    parser.add_argument('--resource-base', default='', help='relative resource prefix in the exported index.html')
    args = parser.parse_args()
    resource_base = args.resource_base.removesuffix('/')
    if args.resource_base and (not re.fullmatch(r'[\w.-]+(?:/[\w.-]+)*', resource_base, flags=re.ASCII)
                               or any(part in ('.', '..') for part in resource_base.split('/'))):
        parser.error('--resource-base requires a relative directory prefix such as releases/version/')
    if resource_base:
        resource_base += '/'
    try:
        files = validate()
        if not args.check:
            export(args.output, files, resource_base)
    except (OSError, ValueError, TypeError, AttributeError, KeyError) as error:
        parser.exit(status=1, message=f'Atlas build failed: {error}\n')


if __name__ == '__main__':
    main()
