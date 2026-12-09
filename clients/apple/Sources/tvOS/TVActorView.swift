import SwiftUI
import TriboonCore

/// Quiet Graphite Actor / Cast Member Filmography page (`GET /api/tmdb/person/:id?append_to_response=combined_credits`).
struct TVActorView: View {
    @ObservedObject var appState: TVAppState
    let person: TMDBCastMember

    @Environment(\.dismiss) private var dismiss
    @State private var detail: TMDBPersonDetail?
    @State private var isLoading = true

    private var filmography: [TMDBTitle] {
        detail?.filmography ?? []
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            TVTheme.ink.ignoresSafeArea()

            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 28) {
                    Button {
                        dismiss()
                    } label: {
                        Image(systemName: "chevron.left")
                    }
                    .buttonStyle(TVQuietIconButtonStyle(size: 42))
                    .accessibilityLabel("Back")
                    .padding(.horizontal, 48)

                    HStack(alignment: .top, spacing: 36) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .fill(TVTheme.raise)
                                .frame(width: 220, height: 300)
                            if let url = detail?.profileURL(size: "w500") ?? person.profileURL(size: "w500") {
                                TVCachedAsyncImage(url: url, maxPixelSize: 500) { img in
                                    img.resizable().scaledToFill()
                                        .frame(width: 220, height: 300, alignment: .top)
                                        .clipped()
                                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                } placeholder: {
                                    Image(systemName: "person.fill")
                                        .font(.system(size: 64))
                                        .foregroundStyle(TVTheme.muted.opacity(0.45))
                                }
                            }
                        }
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(TVTheme.subtleLine, lineWidth: 1))

                        VStack(alignment: .leading, spacing: 12) {
                            Text(detail?.name ?? person.name)
                                .font(.system(size: 46, weight: .bold))
                                .foregroundStyle(TVTheme.text)

                            HStack(spacing: 12) {
                                if let dept = detail?.knownForDepartment, !dept.isEmpty {
                                    Text(dept)
                                        .font(.system(size: 18, weight: .semibold))
                                        .foregroundStyle(TVTheme.amber)
                                }
                                if let born = detail?.birthday, !born.isEmpty {
                                    Text("· Born \(born)")
                                        .font(.system(size: 18))
                                        .foregroundStyle(TVTheme.muted)
                                }
                                if let place = detail?.placeOfBirth, !place.isEmpty {
                                    Text("· \(place)")
                                        .font(.system(size: 18))
                                        .foregroundStyle(TVTheme.muted)
                                        .lineLimit(1)
                                }
                            }

                            if let bio = detail?.biography, !bio.isEmpty {
                                Text(bio)
                                    .font(.system(size: 20))
                                    .foregroundStyle(TVTheme.text.opacity(0.84))
                                    .lineSpacing(4)
                                    .lineLimit(6)
                                    .frame(maxWidth: 1050, alignment: .leading)
                            }
                        }
                    }
                    .padding(.horizontal, 48)

                    if isLoading {
                        HStack(spacing: 14) {
                            ProgressView()
                            Text("Loading filmography…").foregroundStyle(TVTheme.muted)
                        }
                        .padding(.horizontal, 48)
                    } else if !filmography.isEmpty {
                        VStack(alignment: .leading, spacing: 16) {
                            Text("Known For (\(filmography.count))")
                                .font(.system(size: 24, weight: .semibold))
                                .foregroundStyle(TVTheme.text)
                                .padding(.horizontal, 48)

                            LazyVGrid(
                                columns: [GridItem(.adaptive(minimum: appState.posterWidth, maximum: appState.posterWidth + 24), spacing: 22)],
                                spacing: 26
                            ) {
                                ForEach(filmography) { title in
                                    NavigationLink {
                                        TVDetailView(appState: appState, item: title)
                                    } label: {
                                        TVPosterCard(
                                            title: title.displayTitle,
                                            subtitle: title.year.map(String.init),
                                            imageURL: title.posterURL(),
                                            progress: nil,
                                            posterWidth: appState.posterWidth,
                                            rating: title.voteAverage,
                                            quietCaption: true
                                        )
                                    }
                                    .buttonStyle(TVQuietCardButtonStyle())
                                }
                            }
                            .padding(.horizontal, 48)
                        }
                    }
                }
                .padding(.top, 24)
                .padding(.bottom, 72)
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .task(id: person.id) {
            isLoading = true
            defer { isLoading = false }
            if let api = appState.api {
                detail = try? await api.fetchTMDBPerson(personId: person.id)
            }
        }
    }
}
