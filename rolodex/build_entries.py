"""Join the company descriptions with Catfly's fictional world into the entries Antfly indexes."""
import json
from pathlib import Path
import re

HERE = Path(__file__).resolve().parent


def slug(text):
    return re.sub(r'[^a-z0-9]+', '-', text.lower()).strip('-')


def parties(item):
    """Every entry a record belongs to: its company, its contact and anything else it links."""
    return [name for name in [item.get('company'), item.get('contact'), *item.get('links', [])] if name]


def build(companies_path=HERE/'data/companies.json', catfly_path=HERE/'data/catfly.json', places_path=HERE/'data/places.json'):
    companies = json.loads(companies_path.read_text())
    places = json.loads(places_path.read_text())
    catfly = json.loads(catfly_path.read_text())
    # Catfly's own team is named in every standup; a bare first name is never a lookup.
    team = {name.casefold() for name in catfly['team']}
    employers = {company['name'] for company in companies} | {entity['name'] for entity in catfly['entities'] if entity['kind'] == 'org'}
    people = {contact['name'] for contact in catfly['contacts']}
    names = [company['name'] for company in companies] + [entity['name'] for entity in catfly['entities']] + [place['name'] for place in places] + sorted(people)
    if len(set(names)) != len(names):
        raise ValueError('Two entries share a name')
    for contact in catfly['contacts']:
        if contact['company'] not in employers:
            raise ValueError(f"Unknown company: {contact['company']}")
    for item in catfly['items']:
        if item.get('company') and item['company'] not in employers:
            raise ValueError(f"Unknown company: {item['company']}")
        if item.get('contact') and item['contact'] not in people:
            raise ValueError(f"Unknown contact: {item['contact']}")
        if not parties(item) or set(parties(item)) - set(names):
            raise ValueError(f"Record links nothing, or something unknown: {item['title']}")

    def entry(kind, name, detail, description, aliases, weak_aliases, first=()):
        items = [item for item in catfly['items'] if name in parties(item)]
        contacts = [contact for contact in catfly['contacts'] if contact['company'] == name]
        # Entries one step away: its contacts or employer, then whatever shares a record with it.
        related = [other for other in dict.fromkeys([*first, *(contact['name'] for contact in contacts),
                                                     *(other for item in items for other in parties(item))]) if other != name]
        return {
            'id': f"{kind}:{slug(name)}", 'name': name, 'kind': kind, 'detail': detail, 'description': description,
            'aliases': aliases, 'weak_aliases': weak_aliases,
            # Searched to tell apart entries that share a short name; never shown.
            'body': ' '.join([detail, *(item['title'] for item in items), *related]),
            'contacts': [{'name': contact['name'], 'role': contact['role']} for contact in contacts],
            'related': related,
            'items': items,
        }

    entries = [entry('company', company['name'], f"{company['ticker']} · {company['sector']}", company['description'],
                     company['aliases'], company['weak_aliases']) for company in companies]
    entries += [entry(entity['kind'], entity['name'], entity['detail'], entity['description'],
                      entity['aliases'], entity['weak_aliases']) for entity in catfly['entities']]
    entries += [entry('place', place['name'], place['detail'], place['description'], place['aliases'], place['weak_aliases']) for place in places]
    for contact in catfly['contacts']:
        first = contact['name'].split()[0]
        entries.append(entry('person', contact['name'], contact['company'], f"{contact['role']} at {contact['company']}.",
                             [contact['name']], [] if first.casefold() in team else [first], first=[contact['company']]))
    return entries


if __name__ == '__main__':
    entries = build()
    kinds = {}
    for item in entries:
        kinds[item['kind']] = kinds.get(item['kind'], 0) + 1
    print(f"{len(entries)} entries ({', '.join(f'{count} {kind}' for kind, count in kinds.items())}), "
          f"{len(json.loads((HERE/'data/catfly.json').read_text())['items'])} records")
    print('no records:', [item['name'] for item in entries if not item['items']])
