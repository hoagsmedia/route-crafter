import Foundation

struct Membership: Decodable {
    struct Person: Decodable {
        let login: String
        let name: String?
    }
    struct Account: Decodable, Identifiable {
        let id: OwnerID
        let provider: PublicSignIn.Provider
        let email: String?
        let name: String?
        let link: String?
        /// The Tailscale login this member was linked to before it was removed; the member is signed out until relinked.
        let staleLink: String?
        /// The name was typed by the person (Apple), not confirmed by the provider.
        let selfReported: Bool?
        /// A request to join: when it was sent, and the person's optional note (only the owner sees it).
        let requestedAt: String?
        let note: String?
        /// The member's TestFlight invite: invited, failed (with a short reason) or manual.
        let testflight: TestFlightInvite?

        struct TestFlightInvite: Decodable, Equatable {
            let status: String
            let reason: String?
        }

        var requested: Date? {
            guard let requestedAt else { return nil }
            return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(requestedAt))
                ?? (try? Date.ISO8601FormatStyle().parse(requestedAt))
        }
        private let key: String?

        var title: String {
            for value in [name, email, provider == .google ? key : nil] {
                if let value, !value.isEmpty, !value.lowercased().hasPrefix("apple:") { return value }
            }
            return provider.title
        }
        /// The email under a name (for an Apple account, often a private relay address).
        var detail: String? {
            guard let name, !name.isEmpty, let email, !email.isEmpty, email != name else { return nil }
            return email
        }
    }

    let tailscale: [Person]
    let members: [Account]
    let waiting: [Account]
    let logins: [String]
    /// The owner's login: linking to it grants full owner rights.
    let owner: String?

    /// Requests to join, newest first, and the rest of the waiting list.
    var requests: [Account] { waiting.filter { $0.requestedAt != nil } }
    var others: [Account] { waiting.filter { $0.requestedAt == nil } }

    /// Libraries an invite or approval may link to (never the owner's).
    var linkable: [String] { logins.filter { $0 != owner } }
}

// IDs are opaque path components, including when the server sends a SQLite integer.
struct OwnerID: Decodable, Hashable {
    let value: String
    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let number = try? container.decode(Int.self) { value = String(number) }
        else { value = try container.decode(String.self) }
        guard !value.isEmpty, value != ".", value != "..", value.rangeOfCharacter(from: CharacterSet(charactersIn: "/?#%\\")) == nil else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Invalid ID")
        }
    }
}

struct OwnerInvite: Decodable, Identifiable {
    let id: OwnerID
    let note: String?
    let link: String?
    let expires: Date
    let used: Bool

    private enum CodingKeys: CodingKey { case id, note, link, expires, used, usedBy }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        id = try fields.decode(OwnerID.self, forKey: .id)
        note = try fields.decodeIfPresent(String.self, forKey: .note)
        link = try fields.decodeIfPresent(String.self, forKey: .link)
        if let timestamp = try? fields.decode(Double.self, forKey: .expires) {
            expires = Date(timeIntervalSince1970: timestamp > 1e11 ? timestamp / 1000 : timestamp)
        } else {
            let text = try fields.decode(String.self, forKey: .expires)
            let format = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
            if let date = try? format.parse(text) { expires = date }
            else { expires = try Date.ISO8601FormatStyle().parse(text) }
        }
        // Used may be a flag or the redemption time. Never display the redeeming account ID.
        if let flag = try? fields.decode(Bool.self, forKey: .used) { used = flag }
        else if let time = try? fields.decode(Double.self, forKey: .used) { used = time > 0 }
        else { used = try [.used, .usedBy].contains { try fields.contains($0) && !fields.decodeNil(forKey: $0) } }
    }

    static func list(_ data: Data) throws -> [Self] {
        struct Listing: Decodable { let invites: [OwnerInvite] }
        let decoder = JSONDecoder()
        if let listing = try? decoder.decode(Listing.self, from: data) { return listing.invites }
        return try decoder.decode([Self].self, from: data)
    }
}
