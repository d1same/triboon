import Foundation
import TVServices
import TriboonCore

/// Dynamic Apple TV Home Screen Top Shelf extension serving live Continue Watching & Trending shelves
/// written by the main TriboonTV app into the shared App Group container (`TriboonTopShelfStore`).
final class ContentProvider: TVTopShelfContentProvider {
    override func loadTopShelfContent() async -> (any TVTopShelfContent)? {
        let records = TriboonTopShelfStore.load()
        guard !records.isEmpty else { return nil }

        var grouped: [String: [TopShelfItemRecord]] = [:]
        var sectionOrder: [String] = []
        for rec in records {
            if grouped[rec.section] == nil { sectionOrder.append(rec.section) }
            grouped[rec.section, default: []].append(rec)
        }

        let sections: [TVTopShelfItemCollection<TVTopShelfSectionedItem>] = sectionOrder.compactMap { title in
            guard let rows = grouped[title], !rows.isEmpty else { return nil }
            let items: [TVTopShelfSectionedItem] = rows.compactMap { row in
                guard let imgURL = URL(string: row.imageURL),
                      let deepLink = URL(string: "triboon://title/\(row.mediaType)/\(row.tmdbId)")
                else { return nil }
                let item = TVTopShelfSectionedItem(identifier: row.id)
                item.title = row.title
                item.imageShape = .hdtv
                item.setImageURL(imgURL, for: .screenScale1x)
                item.setImageURL(imgURL, for: .screenScale2x)
                item.displayAction = TVTopShelfAction(url: deepLink)
                item.playAction = TVTopShelfAction(url: deepLink)
                return item
            }
            guard !items.isEmpty else { return nil }
            let collection = TVTopShelfItemCollection(items: items)
            collection.title = title
            return collection
        }

        guard !sections.isEmpty else { return nil }
        return TVTopShelfSectionedContent(sections: sections)
    }
}
