import SwiftUI

struct MembersView: View {
    /// Posted when the owner taps a request-to-join notification.
    static let open = Notification.Name("RouteCrafterOpenMembers")
    let connection: [String]
    @EnvironmentObject private var store: Store
    @Environment(\.dismiss) private var dismiss
    @State private var directory: Membership?
    @State private var invites: [OwnerInvite] = []
    @State private var busy = false
    @State private var error: String?
    @State private var removal: Membership.Account?
    @State private var entry: MemberEntry?
    @State private var ownerLink: Membership.Account?

    private var authorized: Bool { store.isOwner && connection == store.connectionID }

    var body: some View {
        List {
            if authorized {
                if let error {
                    Section {
                        Text(error).foregroundStyle(.red)
                        Button("Retry") { Task { await reload() } }
                    }
                }
                if let directory {
                    requests(directory)
                    waiting(directory)
                    members(directory)
                    inviteLinks
                    Section("Tailscale people") {
                        ForEach(directory.tailscale, id: \.login) { person in
                            VStack(alignment: .leading) {
                                Text(person.name ?? person.login)
                                if let name = person.name, name != person.login {
                                    Text(person.login).font(.subheadline).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle("Members").navigationBarTitleDisplayMode(.inline)
        .disabled(busy)
        .overlay { if busy { ProgressView().padding().background(.regularMaterial, in: Capsule()) } }
        .task { await reload() }
        .refreshable { await reload() }
        .onChange(of: authorized, initial: true) { _, allowed in
            if !allowed { entry = nil; removal = nil; dismiss() }
        }
        .sheet(item: $entry, onDismiss: { Task { await reload() } }) { kind in
            MemberEditor(kind: kind, logins: directory?.linkable ?? [], connection: connection)
        }
        .alert("Remove member?", isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }),
               presenting: removal) { member in
            Button("Remove", role: .destructive) { change("members/" + member.id.value, "DELETE") }
            Button("Cancel", role: .cancel) {}
        } message: { member in Text(member.title) }
        .alert("Give full owner access?", isPresented: Binding(get: { ownerLink != nil }, set: { if !$0 { ownerLink = nil } }),
               presenting: ownerLink) { member in
            Button("Give Access", role: .destructive) {
                if let owner = directory?.owner {
                    change("members/" + member.id.value, "PATCH", ["link": owner, "confirmOwner": "true"])
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: { member in Text("\(member.title) will open your library and manage members.") }
    }

    @ViewBuilder private func requests(_ directory: Membership) -> some View {
        if !directory.requests.isEmpty {
            Section("Requests") {
                ForEach(directory.requests) { account in
                    VStack(alignment: .leading, spacing: 10) {
                        accountLabel(account)
                        if account.selfReported == true { Text("Name not verified").font(.caption).foregroundStyle(.secondary) }
                        if let note = account.note, !note.isEmpty { Text(note) }
                        if let when = account.requested {
                            Text(when, format: .relative(presentation: .named)).font(.caption).foregroundStyle(.secondary)
                        }
                        decisions(account, directory)
                    }
                }
            }
        }
    }

    private func decisions(_ account: Membership.Account, _ directory: Membership) -> some View {
        HStack(spacing: 24) {
            Menu("Approve") {
                libraries(directory.linkable) { login in
                    change("waiting/\(account.id.value)/approve", "POST", login.map { ["link": $0] } ?? [:])
                }
            }
            Button(account.requestedAt == nil ? "Dismiss" : "Decline", role: .destructive) { change("waiting/" + account.id.value, "DELETE") }
        }.buttonStyle(.borderless)
    }

    @ViewBuilder private func testflight(_ account: Membership.Account) -> some View {
        switch account.testflight?.status {
        case "invited": Text("TestFlight invite sent").font(.caption).foregroundStyle(.secondary)
        case "failed":
            Button("TestFlight invite failed. Retry") { change("members/\(account.id.value)/testflight", "POST") }
                .font(.caption).buttonStyle(.borderless).foregroundStyle(.red)
        case "manual": Text("TestFlight: add manually").font(.caption).foregroundStyle(.secondary)
        default: EmptyView()
        }
    }

    @ViewBuilder private func waiting(_ directory: Membership) -> some View {
        if !directory.others.isEmpty { Section("Waiting") {
            ForEach(directory.others) { account in
                VStack(alignment: .leading, spacing: 10) {
                    accountLabel(account)
                    decisions(account, directory)
                }
            }
        } }
    }

    private func members(_ directory: Membership) -> some View {
        Section("Members") {
            ForEach(directory.members) { account in
              VStack(alignment: .leading, spacing: 6) {
                Menu {
                    libraries(directory.logins) { login in
                        guard login != account.link else { return }
                        if login != nil, login == directory.owner { ownerLink = account; return }
                        change("members/" + account.id.value, "PATCH", ["link": login])
                    }
                } label: {
                    HStack {
                        accountLabel(account)
                        Spacer()
                        Image(systemName: "chevron.up.chevron.down").font(.caption).foregroundStyle(.secondary)
                    }.contentShape(Rectangle())
                }
                testflight(account)
              }
              .swipeActions(allowsFullSwipe: false) {
                  Button("Remove", role: .destructive) { removal = account }
              }
            }
            Button { entry = .google } label: { Label("Add Google account", systemImage: "person.badge.plus") }
        }
    }

    private func accountLabel(_ account: Membership.Account) -> some View {
        Label {
            VStack(alignment: .leading) {
                Text(account.title).foregroundStyle(.primary)
                if let email = account.detail { Text(email).font(.subheadline).foregroundStyle(.secondary) }
                if let login = account.link { Text(login).font(.subheadline).foregroundStyle(.secondary) }
                if let former = account.staleLink { Text("Link removed: \(former)").font(.subheadline).foregroundStyle(.red) }
            }
        } icon: {
            Image(systemName: account.provider == .apple ? "apple.logo" : "g.circle.fill")
                .accessibilityLabel(account.provider.title)
        }
    }

    @ViewBuilder private func libraries(_ logins: [String], select: @escaping (String?) -> Void) -> some View {
        Button("Own library") { select(nil) }
        ForEach(logins, id: \.self) { login in Button(login) { select(login) } }
    }

    private var inviteLinks: some View {
        Section("Invite links") {
            Button { entry = .invite } label: { Label("New invite link", systemImage: "link") }
            ForEach(invites) { invite in
                let expired = invite.expires <= Date()
                VStack(alignment: .leading) {
                    if let note = invite.note, !note.isEmpty { Text(note) }
                    Text(invite.link ?? "Own library")
                    Group {
                        if invite.used { Text("Used") }
                        else if expired { Text("Expired") }
                        else { Text("Expires \(invite.expires.formatted(date: .abbreviated, time: .shortened))") }
                    }.font(.subheadline).foregroundStyle(.secondary)
                }
                .swipeActions {
                    if !invite.used && !expired {
                        Button("Revoke", role: .destructive) { change("invites/" + invite.id.value, "DELETE") }
                    }
                }
            }
        }
    }

    private func reload() async {
        guard authorized, !busy else { return }
        busy = true
        defer { busy = false }
        await fetchLists()
    }

    private func fetchLists() async {
        error = nil
        do {
            let data = try await store.ownerData("members", connection: connection)
            directory = try JSONDecoder().decode(Membership.self, from: data)
            let links = try await store.ownerData("invites", connection: connection)
            invites = try OwnerInvite.list(links)
        } catch is CancellationError { return }
        catch { self.error = "Couldn’t load members." }
    }

    private func change(_ path: String, _ method: String, _ body: [String: String?]? = nil) {
        guard authorized, !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                _ = try await store.ownerData(path, method: method, body: body, connection: connection)
                await fetchLists()
            } catch is CancellationError { return }
            catch { self.error = "Change failed." }
        }
    }
}

private enum MemberEntry: String, Identifiable {
    case google, invite
    var id: String { rawValue }
}

private struct MemberEditor: View {
    let kind: MemberEntry
    let logins: [String]
    let connection: [String]
    @EnvironmentObject private var store: Store
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var login: String?
    @State private var busy = false
    @State private var error: String?
    @State private var share: CreatedInvite?

    private var value: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private struct CreatedInvite: Identifiable, Decodable {
        let url: URL
        var id: URL { url }
    }

    var body: some View {
        NavigationStack {
            Form {
                if kind == .google {
                    LabeledContent("Email") {
                        TextField("", text: $text).keyboardType(.emailAddress).textContentType(.emailAddress)
                            .textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityLabel("Email")
                    }
                } else {
                    LabeledContent("Note") { TextField("", text: $text).accessibilityLabel("Note") }
                }
                Picker("Library", selection: $login) {
                    Text("Own library").tag(String?.none)
                    ForEach(logins, id: \.self) { Text($0).tag(Optional($0)) }
                }
                if let error { Text(error).foregroundStyle(.red) }
            }
            .multilineTextAlignment(.trailing)
            .navigationTitle(kind == .google ? "Add Google account" : "New invite link")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(kind == .google ? "Add" : "Share") { Task { await submit() } }
                        .disabled(kind == .google && value.isEmpty)
                }
            }
            .disabled(busy)
            .overlay { if busy { ProgressView() } }
        }
        .interactiveDismissDisabled(busy)
        .sheet(item: $share, onDismiss: { dismiss() }) { invite in
            InviteShareSheet(url: invite.url)
        }
        .onChange(of: store.isOwner && store.connectionID == connection) { _, allowed in if !allowed { dismiss() } }
    }

    private func submit() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        var body: [String: String?] = [:]
        if let login { body["link"] = login }
        do {
            if kind == .google {
                body["provider"] = "google"
                body["email"] = value.lowercased()
                _ = try await store.ownerData("members", method: "POST", body: body, connection: connection)
                dismiss()
            } else {
                if !value.isEmpty { body["note"] = value }
                let data = try await store.ownerData("invites", method: "POST", body: body, connection: connection)
                let invite = try JSONDecoder().decode(CreatedInvite.self, from: data)
                guard InviteLink(invite.url) != nil else { throw URLError(.badServerResponse) }
                share = invite
            }
        } catch is CancellationError { return }
        catch { self.error = kind == .google ? "Couldn’t add account." : "Couldn’t create link." }
    }
}

private struct InviteShareSheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
