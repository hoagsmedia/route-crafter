import XCTest
@testable import RouteCrafter

final class GoogleSignInTests: XCTestCase {
    @MainActor func testOnlyCallbackReportsInvitationFailure() {
        XCTAssertThrowsError(try PublicSignIn.checkStatus(403)) { error in
            XCTAssertEqual(error as? PublicSignIn.Failure, .failed)
        }
        XCTAssertThrowsError(try PublicSignIn.checkStatus(429)) { error in
            XCTAssertEqual(error as? PublicSignIn.Failure, .limited)
        }
        XCTAssertNoThrow(try PublicSignIn.checkStatus(200))
        XCTAssertEqual(PublicSignIn.Failure(rawValue: "invitedOnly")?.message, "This Google account isn't invited.")
    }
}
