
'use server'

import { auth, clerkClient } from "@clerk/nextjs/server"
import { z } from "zod"
import prisma from "../prisma"

// Server-side validation
const employeeSchema = z.object({
    department: z.string().max(100).optional(),
    invitationCode: z.string().length(6),
})

const adminSchema = z.object({
    companyName: z.string().min(1).max(100),
    companyWebsite: z.string().url().or(z.literal("")),
    companyLogo: z.string().url().or(z.literal("")),
})

// Get authenticated Clerk user
async function getAuthenticatedUser() {
    const { userId } = await auth()

    if (!userId) {
        throw new Error("Unauthorized. Please sign in.")
    }

    const clerk = await clerkClient()
    const user = await clerk.users.getUser(userId)

    if (!user.firstName) {
        throw new Error("Your account is missing a first name.")
    }

    const email = user.emailAddresses.find(
        (email) => email.id === user.primaryEmailAddressId
    )?.emailAddress

    if (!email) {
        throw new Error("Your account is missing a primary email address.")
    }

    return { clerk, user, email }
}

// Check whether onboarding has already been completed
async function checkExistingUser(clerkId: string) {
    const existingUser = await prisma.user.findUnique({
        where: {
            clerkId,
        },
    })

    if (existingUser) {
        throw new Error("You have already completed onboarding.")
    }
}

// Create Employee
export async function createEmployee(
    department: string | undefined,
    invitationCode: string
) {
    try {
        const validated = employeeSchema.safeParse({
            department,
            invitationCode,
        })

        if (!validated.success) {
            return {
                success: false,
                error: "Invalid onboarding information.",
            }
        }

        const { clerk, user, email } = await getAuthenticatedUser()

        await checkExistingUser(user.id)

        // Create employee and claim invitation code atomically
        const employee = await prisma.$transaction(async (tx) => {

            const code = await tx.code.findFirst({
                where: {
                    code: validated.data.invitationCode,
                    used: false,
                },
            })

            if (!code) {
                throw new Error(
                    "Invalid invitation code or code has already been used."
                )
            }

            // Atomically claim the invitation code
            const claimedCode = await tx.code.updateMany({
                where: {
                    id: code.id,
                    used: false,
                },
                data: {
                    used: true,
                },
            })

            if (claimedCode.count !== 1) {
                throw new Error(
                    "Invalid invitation code or code has already been used."
                )
            }

            // Create employee
            return await tx.user.create({
                data: {
                    clerkId: user.id,
                    firstName: user.firstName!,
                    lastName: user.lastName || "",
                    email,
                    role: "EMPLOYEE",
                    department: validated.data.department || null,
                    companyId: code.companyId,
                },
            })
        })

        // Update Clerk metadata after successful database transaction
        try {
            await clerk.users.updateUserMetadata(user.id, {
                publicMetadata: {
                    onboardingCompleted: true,
                    role: "EMPLOYEE",
                    companyId: employee.companyId,
                },
            })
        } catch (metadataError) {
            console.error("Employee Clerk metadata sync failed:", metadataError)

            // Database record already exists. Do not encourage a duplicate retry.
            return {
                success: true,
                warning: "Your account was created, but account synchronization needs attention.",
            }
        }

        return {
            success: true,
        }

    } catch (error) {
        console.error("Employee onboarding error:", error)

        return {
            success: false,
            error: error instanceof Error
                ? error.message
                : "Failed to complete employee onboarding.",
        }
    }
}

// Create Admin
export async function createAdmin(
    companyName: string,
    companyWebsite: string,
    companyLogo: string
) {
    try {
        const validated = adminSchema.safeParse({
            companyName,
            companyWebsite,
            companyLogo,
        })

        if (!validated.success) {
            return {
                success: false,
                error: "Invalid company information.",
            }
        }

        const { clerk, user, email } = await getAuthenticatedUser()

        await checkExistingUser(user.id)

        // Create company and admin atomically
        const result = await prisma.$transaction(async (tx) => {

            const company = await tx.company.create({
                data: {
                    name: validated.data.companyName,
                    website: validated.data.companyWebsite,
                    logo: validated.data.companyLogo,
                },
            })

            const admin = await tx.user.create({
                data: {
                    clerkId: user.id,
                    firstName: user.firstName!,
                    lastName: user.lastName || "",
                    email,
                    role: "ADMIN",
                    department: null,
                    companyId: company.id,
                },
            })

            return {
                company,
                admin,
            }
        })

        // Update Clerk metadata
        try {
            await clerk.users.updateUserMetadata(user.id, {
                publicMetadata: {
                    onboardingCompleted: true,
                    role: "ADMIN",
                    companyId: result.company.id,
                },
            })
        } catch (metadataError) {
            console.error("Admin Clerk metadata sync failed:", metadataError)

            return {
                success: true,
                warning: "Your company was created, but account synchronization needs attention.",
            }
        }

        return {
            success: true,
        }

    } catch (error) {
        console.error("Admin onboarding error:", error)

        return {
            success: false,
            error: error instanceof Error
                ? error.message
                : "Failed to complete admin onboarding.",
        }
    }
}
